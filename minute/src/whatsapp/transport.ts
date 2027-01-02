import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { activeRecipient, type Pilot } from "./access.js";
import { queueContent, type Controls } from "./adapter.js";
import { hasStopReview, onHold } from "./consent.js";
import { day, inWindow, notificationFor, reserveNotice, retryAfter, type Template } from "./delivery.js";
import { endpointId, isFuture, noIdentityHold, unseal } from "./identity.js";
import { ownedRun } from "./events.js";
import { claimMessage, recordSendResult, type SendResult } from "./outbox.js";
import { readProof } from "./proof.js";
import { actionDigest } from "./routing.js";
import { immediate } from "./schema.js";

const control = z.object({ id: z.string().min(1).max(200), title: z.string().min(1).max(20) });
const contentSchema = z.object({
  text: z.string().min(1).max(4096),
  view: z.enum(["desktop", "mobile"]).optional(),
  controls: z.union([
    z.object({ button: control }),
    z.object({ rows: z.array(control.extend({ description: z.string().max(72) })).min(1).max(10) }),
  ]).optional(),
});
const accepted = z.object({ messages: z.array(z.object({ id: z.string().regex(/^wamid\.[!-~]{1,506}$/) })).length(1) });
const uploaded = z.object({ id: z.string().regex(/^\d+$/) });
type Graph = ReturnType<typeof cloudApi>;
class Retryable extends Error {
  constructor(readonly delayMs?: number) { super("Retryable WhatsApp request"); }
}

const templateList = z.object({ data: z.array(z.object({
  name: z.string(), language: z.string(), status: z.string(), category: z.string(),
  components: z.array(z.object({ type: z.string(), text: z.string().optional() })),
})) });

function messageBody(text: string, image?: string, controls?: Controls) {
  if (image) return { type: "image", image: { id: image, caption: text } };
  if (!controls) return { type: "text", text: { body: text, preview_url: false } };
  const body = { text };
  const interactive = "button" in controls
    ? { type: "button", body, action: { buttons: [{ type: "reply", reply: controls.button }] } }
    : { type: "list", body, action: { button: "Choose request", sections: [{ rows: controls.rows }] } };
  return { type: "interactive", interactive };
}

export function cloudApi(phone: string, version: string, token: string, request: typeof fetch = fetch) {
  if (!/^\d+$/.test(phone) || !/^v\d+\.\d+$/.test(version) || !token.trim()) throw new Error("Invalid Cloud API settings");
  const base = `https://graph.facebook.com/${version}/${phone}`;
  const headers = { Authorization: `Bearer ${token}` };
  return {
    async approved(waba: string, template: Template) {
      if (!/^\d+$/.test(waba)) return false;
      const url = new URL(`https://graph.facebook.com/${version}/${waba}/message_templates`);
      url.searchParams.set("name", template.name);
      url.searchParams.set("fields", "name,language,status,category,components");
      const response = await request(url.href, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) })
        .catch(() => { throw new Retryable(); });
      if (response.status === 429 || response.status >= 500) throw new Retryable(retryAfter(response));
      if (!response.ok) return false;
      const { data } = templateList.parse(await response.json());
      return data.some(item => item.name === template.name && item.language === template.language.code &&
        item.status === "APPROVED" && item.category === "UTILITY" &&
        item.components.some(c => c.type === "BODY" && c.text?.trim()) &&
        item.components.every(c => ["BODY", "FOOTER"].includes(c.type) && !c.text?.includes("{{")));
    },
    async upload(bytes: Buffer) {
      const body = new FormData();
      body.set("messaging_product", "whatsapp");
      body.set("file", new Blob([Uint8Array.from(bytes)], { type: "image/png" }), "preview.png");
      const response = await request(base + "/media", {
        method: "POST", headers, body, signal: AbortSignal.timeout(30_000), redirect: "error",
      }).catch(() => { throw new Retryable(); });
      if (response.status === 429 || response.status >= 500 || response.status === 408) {
        throw new Retryable(retryAfter(response));
      }
      if (!response.ok) throw new Error("WhatsApp preview upload failed");
      return uploaded.parse(await response.json()).id;
    },
    async send(recipient: string, text: string, image?: string, controls?: Controls,
      callbackId?: string, template?: Template): Promise<SendResult> {
      try {
        const response = await request(base + "/messages", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            messaging_product: "whatsapp", recipient_type: "individual", recipient,
            biz_opaque_callback_data: callbackId,
            ...(template ? { type: "template", template } : messageBody(text, image, controls)),
          }),
        });
        if (response.status === 429) return { state: "retry", delayMs: retryAfter(response) };
        if (!response.ok) return { state: response.status >= 500 || response.status === 408 ? "unknown" : "failed" };
        return { state: "accepted", wamid: accepted.parse(await response.json()).messages[0].id };
      } catch {
        // Meta may have accepted the message before the connection failed.
        return { state: "unknown" };
      }
    },
  };
}

// A version can change while the list waits in the outbox. Drop just the stale rows.
function liveControls(db: DatabaseSync, id: string, controls: Controls, key: string): Controls | undefined {
  const isDraft = (token: string) => /^(?:media|request)\./.test(token);
  const draft = (token: string) => Boolean(db.prepare(`SELECT 1 FROM wa_media m JOIN wa_outbox o ON o.id = m.prompt_id
    WHERE o.id = ? AND m.digest = ? AND m.state = 'confirm' AND m.expires_ms > ? AND o.grant_id = m.grant_id`)
    .get(id, actionDigest(token), Date.now()));
  if ("button" in controls && isDraft(controls.button.id)) return draft(controls.button.id) ? controls : undefined;
  const live = db.prepare(`
    SELECT a.action FROM wa_actions a JOIN wa_outbox o ON o.id = a.outbox_id
    JOIN wa_runs r ON r.run_id = a.run_id AND r.grant_id = o.grant_id
    LEFT JOIN wa_outbox p ON p.id = a.source_id AND p.run_id = r.run_id AND p.revision = a.revision
    WHERE a.outbox_id = ? AND a.digest = ? AND a.expires_ms > ? AND a.used_event_id IS NULL
      AND r.closed_ms IS NULL AND r.active_job_id IS NULL AND r.version = a.run_version AND r.revision = a.revision
      AND ((a.action = 'select' AND a.source_id IS NULL) OR
        (p.state = 'accepted' AND p.delivery IS NOT 'failed' AND p.endpoint_id = o.endpoint_id AND p.grant_id = o.grant_id))
  `);
  const action = (token: string) => live.get(id, actionDigest(token), Date.now())?.action;
  if ("rows" in controls) {
    const rows = controls.rows.filter(row => isDraft(row.id) ? draft(row.id) : action(row.id) === "select");
    return rows.length ? { rows } : undefined;
  }
  const kind = action(controls.button.id);
  if (kind === "approve") {
    readProof(key, "desktop");
    readProof(key, "mobile");
  }
  return kind === "approve" || kind === "close" ? controls : undefined;
}

export async function dispatchOne(db: DatabaseSync, pilot: Pilot, graph: Graph) {
  const endpoint = endpointId(db, pilot.destination);
  if (!endpoint || hasStopReview(db, endpoint)) return;
  const row = db.prepare(`
    SELECT o.id, o.run_id, o.grant_id, o.revision, o.effect_key, p.encrypted, v.proof_key
    FROM wa_outbox o JOIN wa_payloads p ON p.outbox_id = o.id AND p.id = o.payload_ref
    JOIN wa_grants g ON g.id = o.grant_id JOIN wa_bindings b ON b.id = g.binding_id
    LEFT JOIN wa_revisions v ON v.run_id = o.run_id AND v.revision = o.revision
    WHERE o.endpoint_id = ? AND o.state = 'pending' AND o.due_ms <= ?
      AND g.playground_id = ? AND g.repo_id = ? AND ${noIdentityHold}
    ORDER BY o.due_ms, o.rowid LIMIT 1
  `).get(endpoint, Date.now(), pilot.playground.id, pilot.repoId);
  if (!row) return;
  const id = String(row.id);
  const grantId = String(row.grant_id);
  const runId = row.run_id as string | null;
  const notice = notificationFor(pilot.templates, String(row.effect_key));
  const claim = claimMessage(db, id, message => {
    const now = Date.now();
    if (now - message.created_ms >= day || !message.last_user_ms || isFuture(message.last_user_ms, now)) return false;
    if (inWindow(message.last_user_ms, now)) return true;
    if (!notice || !runId || !reserveNotice(db, id, message.contact_id, runId, now)) return false;
    return "template";
  });
  if (!claim) {
    db.prepare(`UPDATE wa_outbox SET state = 'suppressed', payload_ref = NULL, updated_ms = ?
      WHERE id = ? AND state = 'pending'`).run(Date.now(), id);
    return;
  }
  const template = claim.mode === "template" ? notice : undefined;
  const { callbackId } = claim;
  function recipient() {
    const access = activeRecipient(db, pilot, grantId);
    const last = access?.requester.lastUserMs;
    if (!access || !last || isFuture(last) || inWindow(last) === Boolean(template)) return;
    if (runId && !ownedRun(db, access.scope, access.requester, runId)) return;
    const valid = db.prepare(`
      SELECT 1 FROM wa_outbox o LEFT JOIN wa_runs r ON r.run_id = o.run_id AND o.grant_id = r.grant_id
      LEFT JOIN runs s ON s.id = r.run_id
      WHERE o.id = ? AND o.state = 'sending' AND o.callback_id = ? AND o.created_ms > ?
        AND (o.run_id IS NULL OR (r.run_id IS NOT NULL AND
          (o.revision IS NULL OR (r.revision = o.revision AND (r.closed_ms IS NULL OR EXISTS (
            SELECT 1 FROM wa_outcomes f WHERE f.run_id = r.run_id AND f.revision = o.revision
              AND o.effect_key = 'outcome/' || r.repo_id || '/' || r.pr_number || '/' || f.outcome
          ))))))
        AND (o.effect_key NOT GLOB 'proof/*' AND o.effect_key NOT GLOB 'resend/*'
          OR s.status = 'proof')
    `).get(id, callbackId, Date.now() - day);
    if (valid) return { bsuid: access.sender.bsuid, consentMs: access.requester.consentMs };
  }

  let result: SendResult = { state: "suppressed" };
  let preview = false;
  const to = recipient();
  try {
    if (to && template) {
      const approved = await graph.approved(pilot.destination.wabaId, template);
      const current = recipient();
      if (approved && current?.bsuid === to.bsuid && current.consentMs === to.consentMs) {
        result = await graph.send(to.bsuid, "", undefined, undefined, claim.callbackId, template);
      }
    } else if (to) {
      const content = contentSchema.parse(JSON.parse(unseal(["message", id, runId ?? grantId],
        row.encrypted as Uint8Array, pilot.keys.encryption)));
      preview = Boolean(content.view);
      const controls = content.controls && liveControls(db, id, content.controls, String(row.proof_key));
      const media = content.view ? await graph.upload(readProof(String(row.proof_key), content.view)) : undefined;
      const current = recipient();
      if ((!content.controls || controls) && current?.bsuid === to.bsuid && current.consentMs === to.consentMs) {
        result = await graph.send(to.bsuid, content.text, media, controls, claim.callbackId);
      }
    }
  } catch (error) {
    result = error instanceof Retryable ? { state: "retry", delayMs: error.delayMs } : { state: "failed" };
  }
  immediate(db, () => {
    if ((result.state === "suppressed" || result.state === "retry") && onHold(db, endpoint, grantId)) {
      // Nothing was sent. Return the intent to the queue without spending an attempt or a notice.
      db.prepare(`UPDATE wa_outbox SET state = 'pending', attempts = attempts - 1, callback_id = NULL, updated_ms = ?
        WHERE id = ? AND attempts = ? AND state = 'sending'`).run(Date.now(), id, claim.attempts);
      db.prepare("DELETE FROM wa_notifications WHERE outbox_id = ?").run(id);
      return;
    }
    if (result.state === "retry") {
      const current = recipient();
      if (!current || current.consentMs !== to?.consentMs) result = { state: "suppressed" };
      else if (claim.attempts >= 3) result = { state: "failed" };
    }
    const unsure = result.state === "unknown";
    const recover = preview && (unsure || result.state === "failed") && row.revision && recipient();
    if (!recordSendResult(db, id, claim.attempts, result)) return;
    if (result.state !== "unknown" && result.state !== "accepted") {
      db.prepare("DELETE FROM wa_notifications WHERE outbox_id = ?").run(id);
    }
    if (recover && runId) {
      queueContent(db, pilot.keys.encryption, {
        grantId, runId, revision: Number(row.revision), effectKey: "recovery/" + id,
      }, { text: unsure
        ? `I’m not sure preview ${row.revision} reached you. If you can’t see it, reply to this message with RESEND.`
        : `I couldn’t send preview ${row.revision}. Reply to this message with RESEND to retry, or start a new request with NEW.` });
    }
  });
}
