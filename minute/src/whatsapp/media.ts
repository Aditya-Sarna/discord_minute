import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { LIMITS } from "../limits.js";
import { takeToken } from "../rate-limit.js";
import { activeRecipient, type Pilot } from "./access.js";
import { queueContent } from "./adapter.js";
import { hasStopReview, inboundConsent, onHold, preferenceFor } from "./consent.js";
import { authorizeRun, startRequest, type RequesterInput } from "./events.js";
import { endpointId, noIdentityHold, resolveRequester, seal, senderTag, unseal } from "./identity.js";
import { mediaItem, type mediaProcessor } from "./media-files.js";
import { actionDigest, feedbackKind, routeReply, unavailable } from "./routing.js";
import { immediate } from "./schema.js";

type Inbound = RequesterInput & { receiptId: string; quoted?: string; encryption: Buffer };
const expires = 15 * 60_000;

function access(db: DatabaseSync, input: Inbound, now: number) {
  const who = resolveRequester(db, input.scope, input.sender, input.lookupKey, input.providerMs, now);
  if (who && who.consent === "allowed" && input.providerMs > (who.consentMs ?? 0) &&
      !hasStopReview(db, input.scope.endpointId)) return who;
}

export function queueMedia(db: DatabaseSync, input: Inbound, kind: string, raw: unknown, now: number) {
  const who = access(db, input, now);
  if (!who || input.providerMs < now - expires) return { decision: "denied" };
  let runId: string | null = null;
  let version: number | null = null;
  if (input.quoted !== undefined) {
    const source = db.prepare(`
      SELECT run_id, revision FROM wa_outbox WHERE endpoint_id = ? AND grant_id = ? AND wamid = ?
        AND state = 'accepted' AND mode = 'session' AND delivery IS NOT 'failed'
        AND (effect_key GLOB 'proof/*' OR effect_key GLOB 'resend/*')
    `).get(input.scope.endpointId, who.grantId, input.quoted);
    if (!source) return unavailable(db, input, who, "unknown_quote");
    runId = String(source.run_id);
    const owner = authorizeRun(db, { ...input, runId }, now);
    if (!owner || owner.revision !== source.revision || owner.run.status !== "proof" || owner.activeJobId) {
      return unavailable(db, input, who, "stale_preview");
    }
    version = owner.version;
  }
  const parsed = mediaItem.safeParse(raw);
  if (!parsed.success || !parsed.data.mime_type.startsWith(kind === "document" ? "text/" : kind + "/")) {
    return { decision: "unsupported" };
  }
  if (!takeToken("media:whatsapp:" + who.memberId, LIMITS.jobsPerUserHour, db)) return { decision: "rate_limited" };
  const encrypted = seal(["media", input.receiptId, who.grantId],
    JSON.stringify({ ...parsed.data, quoted: input.quoted }), input.encryption);
  db.prepare(`
    INSERT INTO wa_media(event_id, grant_id, run_id, run_version, encrypted, expires_ms, state)
    VALUES (?, ?, ?, ?, ?, ?, 'queued')
  `).run(input.receiptId, who.grantId, runId, version, encrypted, now + expires);
  return { decision: "media_queued" };
}

export function confirmMedia(db: DatabaseSync, input: Inbound, id: string, now: number) {
  const who = access(db, input, now);
  if (!who || !input.quoted || !/^(?:media|request)\.[\w-]{32}$/.test(id)) return { decision: "denied" };
  const pending = db.prepare(`
    SELECT m.event_id, m.encrypted, m.run_id, m.prompt_id FROM wa_media m JOIN wa_outbox o ON o.id = m.prompt_id
    LEFT JOIN wa_runs r ON r.run_id = m.run_id
    WHERE m.digest = ? AND m.state = 'confirm' AND m.expires_ms > ? AND m.grant_id = ?
      AND o.grant_id = m.grant_id AND o.endpoint_id = ? AND o.wamid = ? AND o.state = 'accepted'
      AND o.delivery IS NOT 'failed' AND (m.run_id IS NULL OR (r.version = m.run_version AND r.closed_ms IS NULL))
  `).get(actionDigest(id), now, who.grantId, input.scope.endpointId, input.quoted);
  if (!pending) return unavailable(db, input, who, "invalid_action");
  const event = String(pending.event_id);
  const { text, quoted } = JSON.parse(unseal(["extracted", event, who.grantId],
    pending.encrypted as Uint8Array, input.encryption)) as { text: string; quoted?: string };
  db.prepare(`UPDATE wa_media SET state = 'used', encrypted = NULL, digest = NULL,
    confirmed_event_id = ? WHERE event_id = ?`).run(input.receiptId, event);
  // A typed request can share its list with existing previews. Using one row retires the others.
  db.prepare("UPDATE wa_actions SET expires_ms = 0 WHERE outbox_id = ? AND used_event_id IS NULL").run(pending.prompt_id);
  db.prepare("DELETE FROM wa_selections WHERE outbox_id = ?").run(pending.prompt_id);
  if (feedbackKind(text) !== "edit" || preferenceFor(text)) return { decision: "unsupported" };
  if (pending.run_id && quoted) return routeReply(db, { ...input, text, quoted }, now);
  if (pending.run_id || quoted) return { decision: "invalid_action" };
  return startRequest(db, { ...input, text }, now);
}

export function expireMedia(db: DatabaseSync, startup = false) {
  db.prepare(`UPDATE wa_media SET state = 'expired', digest = NULL, encrypted = NULL
    WHERE state IN ('queued','running','confirm') AND (expires_ms <= ? OR (? = 1 AND state = 'running'))`)
    .run(Date.now(), Number(startup));
}

export async function processMedia(db: DatabaseSync, pilot: Pilot, extract: ReturnType<typeof mediaProcessor>) {
  const endpoint = endpointId(db, pilot.destination);
  if (!endpoint || hasStopReview(db, endpoint)) return;
  const work = db.prepare(`
    UPDATE wa_media SET state = 'running' WHERE event_id = (
      SELECT m.event_id FROM wa_media m JOIN wa_events e ON e.id = m.event_id
      JOIN wa_grants g ON g.id = m.grant_id JOIN wa_bindings b ON b.id = g.binding_id
      WHERE m.state = 'queued' AND m.expires_ms > ?
        AND e.endpoint_id = ? AND g.playground_id = ? AND g.repo_id = ? AND ${noIdentityHold}
      ORDER BY m.expires_ms LIMIT 1
    ) RETURNING event_id, grant_id, encrypted, run_id
  `).get(Date.now(), endpoint, pilot.playground.id, pilot.repoId);
  if (!work) return;
  const grant = String(work.grant_id);
  const event = String(work.event_id);
  const current = () => {
    const access = activeRecipient(db, pilot, grant);
    const row = db.prepare(`
      SELECT e.provider_ms, r.pr_number, r.revision FROM wa_media m JOIN wa_events e ON e.id = m.event_id
      LEFT JOIN wa_runs r ON r.run_id = m.run_id
      WHERE m.event_id = ? AND m.expires_ms > ? AND m.state = 'running'
        AND (m.run_id IS NULL OR (r.version = m.run_version AND r.closed_ms IS NULL))
    `).get(event, Date.now());
    if (!access || !row || Number(row.provider_ms) <= (access.requester.consentMs ?? 0)) return;
    return { ...access, providerMs: Number(row.provider_ms), pr: row.pr_number, revision: row.revision };
  };
  let result: { text: string; quoted?: string } | undefined;
  let stop = false;
  try {
    const guard = () => { if (!current()) throw new Error("Inactive media request"); };
    guard();
    const raw = JSON.parse(unseal(["media", event, grant], work.encrypted as Uint8Array, pilot.keys.encryption));
    const item = mediaItem.parse(raw);
    const extracted = (await extract(item, guard)).trim();
    const voice = item.mime_type.startsWith("audio/");
    stop = voice && preferenceFor(extracted) === "stopped";
    const ask = [item.caption?.trim(), extracted].filter(Boolean).join("\n");
    const text = work.run_id ? ask : ask.replace(/^NEW\s+/i, "");
    if (extracted && text.length <= 800 && !/[\0\u202a-\u202e\u2066-\u2069]/.test(text) &&
        feedbackKind(text) === "edit" && !preferenceFor(text)) result = { text, quoted: raw.quoted };
  } catch {
    // Never expose a media URL, header, file, transcript or model error to logs.
  }
  immediate(db, () => {
    const active = current();
    if (!active && onHold(db, endpoint, grant)) {
      db.prepare("UPDATE wa_media SET state = 'queued' WHERE event_id = ? AND state = 'running'").run(event);
      return;
    }
    if (!active || !result || stop) {
      db.prepare(`UPDATE wa_media SET state = 'failed', encrypted = NULL WHERE event_id = ? AND state = 'running'`).run(event);
      if (!active) return;
      if (stop) {
        const tag = senderTag(endpoint, active.sender.bsuid, pilot.keys.lookup)!;
        inboundConsent(db, { endpoint, tag, eventId: event, decision: "stopped", providerMs: active.providerMs, now: Date.now() });
        return;
      }
      queueContent(db, pilot.keys.encryption, { grantId: grant, effectKey: `select/media-error/${event}` as const },
        { text: "I couldn’t use that file. Send a short text request or reply directly to a preview." });
      return;
    }
    const token = "media." + randomBytes(24).toString("base64url");
    const title = work.run_id ? "Apply edit" : "Start request";
    const target = work.run_id ? `Edit #${active.pr} · Preview ${active.revision}?` : "Start a new request?";
    const prompt = queueContent(db, pilot.keys.encryption, { grantId: grant, effectKey: `select/media/${event}` as const }, {
      text: `${target}\n\n${result.text}\n\nCheck the text before confirming. Expires in 15 minutes.`,
      controls: { button: { id: token, title } },
    });
    db.prepare(`UPDATE wa_media SET state = 'confirm', prompt_id = ?, digest = ?, encrypted = ?, expires_ms = ?
      WHERE event_id = ?`).run(prompt, actionDigest(token), seal(["extracted", event, grant],
      JSON.stringify(result), pilot.keys.encryption), Date.now() + expires, event);
  });
}
