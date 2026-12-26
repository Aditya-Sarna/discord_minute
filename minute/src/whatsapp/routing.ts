import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { playgroundById } from "../config.js";
import { clampRequest, LIMITS } from "../limits.js";
import { enqueue } from "../queue.js";
import { rateLimitedMessage, takeToken } from "../rate-limit.js";
import { parseUndo } from "../simple-edit.js";
import { saveRun } from "../store.js";
import { parseTurn } from "../turns.js";
import { previewContent, queueContent } from "./adapter.js";
import { hasStopReview } from "./consent.js";
import { authorizeRun, startRequest, type RequesterInput } from "./events.js";
import { audit, resolveRequester, seal, unseal } from "./identity.js";
import { questionIn } from "./question.js";

type Reply = RequesterInput & {
  receiptId: string; encryption: Buffer; text: string; quoted?: string;
  control?: { kind: "button" | "list"; id: string };
};
type Owner = NonNullable<ReturnType<typeof authorizeRun>>;
type Result = { decision: string; jobId?: string };
type Action = "select" | "approve" | "close";
// A stored revision without an accepted image can only be selected for a resend.
type Binding = { runId: string; revision: number; version: number; source: string | null };
type Candidate = Binding & { number: number; summary: string };
const lifetime = 15 * 60_000;
const token = () => randomBytes(24).toString("base64url");
export const actionDigest = (value: string) => createHash("sha256").update(value).digest();

function saveAction(db: DatabaseSync, id: string, prompt: string, action: Action, choice: Binding, expires: number) {
  db.prepare(`
    INSERT INTO wa_actions(digest, outbox_id, run_id, revision, action, expires_ms, run_version, source_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(actionDigest(id), prompt, choice.runId, choice.revision, action, expires, choice.version, choice.source);
}

function summary(text: string, max: number) {
  return text.replace(/\s+/g, " ").trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

function promptAllowed(db: DatabaseSync, memberId: string) {
  return takeToken("prompt:whatsapp:" + memberId, LIMITS.iteratesPerUserHour, db);
}

function confirm(db: DatabaseSync, input: Reply, owner: Owner, source: string, action: "approve" | "close", now: number) {
  const { run, requester, revision, version } = owner;
  if (!run.prNumber) return { decision: "unavailable" };
  if (!promptAllowed(db, requester.memberId)) return { decision: "rate_limited" };
  const id = token();
  const question = action === "approve"
    ? "Send this exact version to engineering for review? Engineering decides whether to merge."
    : "Close this request in Minute? The GitHub draft will remain open.";
  const prompt = queueContent(db, input.encryption, {
    runId: run.id, grantId: requester.grantId, revision, effectKey: "confirm/" + input.receiptId,
  }, {
    text: `#${run.prNumber} · Preview ${revision}\n${summary(run.lastSummary ?? "", 300)}\n\n${question}\nExpires in 15 minutes.`,
    controls: { button: { id, title: action === "approve" ? "Approve preview" : "Close request" } },
  });
  saveAction(db, id, prompt, action, { runId: run.id, revision, version, source }, now + lifetime);
  return { decision: "confirmation" };
}

/** Hold typed text for one confirmation. It shares the encrypted, expiring record used for extracted files. */
function saveDraft(db: DatabaseSync, input: Reply, grantId: string, prompt: string, id: string, text: string, expires: number) {
  db.prepare(`
    INSERT INTO wa_media(event_id, grant_id, encrypted, expires_ms, state, prompt_id, digest)
    VALUES (?, ?, ?, ?, 'confirm', ?, ?)
  `).run(input.receiptId, grantId, seal(["extracted", input.receiptId, grantId], JSON.stringify({ text }), input.encryption),
    expires, prompt, actionDigest(id));
}

/** Another request is open but cannot take this message, so ask before starting separate work. */
function offerNew(db: DatabaseSync, input: Reply, grantId: string, memberId: string, text: string, now: number) {
  if (!promptAllowed(db, memberId)) return { decision: "rate_limited" };
  const id = "request." + token();
  const prompt = queueContent(db, input.encryption, { grantId, effectKey: `select/${input.receiptId}` as const }, {
    text: `Start this as a new request?\n“${summary(text, 300)}”\n\nTo change an existing request instead, reply to its latest preview. Expires in 15 minutes.`,
    controls: { button: { id, title: "Start request" } },
  });
  saveDraft(db, input, grantId, prompt, id, text, now + lifetime);
  return { decision: "new_request_prompt" };
}

function choose(db: DatabaseSync, input: Reply, grantId: string, memberId: string,
  choices: Candidate[], feedback: string, page: number, now: number, startable: boolean) {
  if (!promptAllowed(db, memberId)) return { decision: "rate_limited" };
  // WhatsApp lists hold ten rows. Leave one for starting a separate request.
  const shown = choices.slice(0, startable ? 9 : 10);
  const rows = shown.map(choice => ({
    id: token(), title: `#${choice.number} · v${choice.revision}`, description: summary(choice.summary, 72) || "Preview",
  }));
  const instruction = feedback === "RESEND" ? "Choose a preview to see it again." :
    `Which request is this for?\n“${summary(feedback, 300)}”`;
  const next = choices.length > shown.length ?
    ` Send REQUESTS${startable ? "" : " " + (page + 1)} to browse more previews.` : "";
  const fresh = { id: "request." + token(), title: "Start a new request", description: summary(feedback, 72) };
  const prompt = queueContent(db, input.encryption, { grantId, effectKey: `select/${input.receiptId}` as const }, {
    text: `${instruction}\nYou can also reply to an image directly. This list expires in 15 minutes.${next}`,
    controls: { rows: startable ? [...rows, fresh] : rows },
  });
  const expires = now + lifetime;
  db.prepare("INSERT INTO wa_selections(outbox_id, encrypted, expires_ms) VALUES (?, ?, ?)")
    .run(prompt, seal(["selection", prompt, grantId], feedback, input.encryption), expires);
  rows.forEach((row, index) => saveAction(db, row.id, prompt, "select", shown[index], expires));
  if (startable) saveDraft(db, input, grantId, prompt, fresh.id, feedback, expires);
  return { decision: "selection" };
}

function approved(db: DatabaseSync, owner: Owner) {
  return Boolean(db.prepare("SELECT 1 FROM wa_approvals WHERE run_id = ? AND revision = ? AND handoff <> 'blocked'")
    .get(owner.run.id, owner.revision));
}

function ready(db: DatabaseSync, owner: Owner) {
  return !owner.activeJobId && owner.run.status === "proof" && owner.revision > 0 && !approved(db, owner);
}

// "Close button" and "link colour" name parts of a page. They are not commands.
const pageElement = /^(?:start|link|close|confirm|cancel)\s+(?:button|link|icon|label|colou?r)s?\b/i;
// "Stop the banner from moving" is an edit. "Stop the messages" and "close the request" are not.
const pageAction = /^(?:stop|close|start|link)\s+(?:the|an?|our)\s+(?!.*\b(?:messages?|messaging|texts|texting|notifications?|updates?|chat|requests?|previews?|jobs?|runs?|builds?|work|pull request|pr)\b)\S/i;
const answerThenEdit = /^(?:yes|no)[\s,.!]+(?:please\s+)?(?:make|change|move|use|add|remove|put|set|turn|hide|replace)\s+\S/i;
const greeting = /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|help)(?: (?:there|minute))?$/i;
const thanks = /^(?:thanks|thank you|ok|okay|great|nice|cool)(?: (?:minute|so much|a lot))?$/i;
const words = (text: string) => text.replace(/[^\p{L}\p{N}\s]+/gu, "").trim();

export function feedbackKind(text: string) {
  if (pageElement.test(text) || pageAction.test(text) || answerThenEdit.test(text)) return "edit";
  if (greeting.test(words(text)) || thanks.test(words(text)) || !words(text)) return "unsupported";
  const turn = parseTurn(text, false);
  if (turn.kind === "mobile") return "mobile";
  if (/^resend$/i.test(text)) return "desktop";
  if (/^close(?: request)?[.!]?$/i.test(text)) return "close";
  if (turn.kind === "handoff" || /^(?:approve|approved|sign off|handoff|hand off)[.!]?$/i.test(text)) return "approve";
  if (!text || turn.kind === "cancel" ||
      /^(?:new|approve|approved|yes|no|confirm|start|link|sign off|handoff|close|requests|cancel|stop|looks good|ship it|lgtm)\b/i.test(text)) {
    return "unsupported";
  }
  return "edit";
}

function claim(db: DatabaseSync, owner: Owner, type: "iterate" | "handoff", payload: unknown) {
  const { run, version, revision } = owner;
  const jobId = enqueue(type, run.id, payload, 0, db);
  const claimed = db.prepare(`
    UPDATE wa_runs SET version = version + 1, active_job_id = ?
    WHERE run_id = ? AND version = ? AND revision = ? AND active_job_id IS NULL AND closed_ms IS NULL
  `).run(jobId, run.id, version, revision);
  if (!claimed.changes) throw new Error("WhatsApp job claim lost");
  saveRun({ ...run, status: "working" }, db);
  return { decision: "queued", jobId };
}

// Recheck this when a list is consumed. Another send may have started in the meantime.
// An unknown send is never repeated on its own, but a requester who can't see it may ask again.
const unsettledPreview = `SELECT 1 FROM wa_outbox
  WHERE (effect_key GLOB 'proof/*' OR effect_key GLOB 'resend/*') AND state IN ('pending','sending')`;

function feedback(db: DatabaseSync, input: Reply, owner: Owner, text: string): Result {
  const { run, revision, requester } = owner;
  const kind = feedbackKind(text);
  if (kind !== "edit" && kind !== "desktop" && kind !== "mobile") return { decision: "unsupported" };
  if (kind !== "edit" && db.prepare(`${unsettledPreview} AND run_id = ? AND revision = ?`).get(run.id, revision)) {
    return { decision: "busy" };
  }
  if (kind === "edit" && (run.iterationCount ?? 0) >= LIMITS.iterations) return { decision: "iteration_limit" };
  if (!takeToken(`iterate:whatsapp:${requester.memberId}`, LIMITS.iteratesPerUserHour, db)) {
    return { decision: "rate_limited" };
  }
  if (kind === "edit") return claim(db, owner, "iterate", { text });
  queueContent(db, input.encryption, {
    grantId: requester.grantId, runId: run.id, revision, effectKey: "resend/" + input.receiptId,
  }, previewContent(revision, kind, run.lastSummary ?? "", run.prNumber));
  return { decision: "resend" };
}

// Call only after verifying the sender's grant and current consent. Do not
// reveal whether a different person, request or revision exists.
export function unavailable(db: DatabaseSync, input: Pick<Reply, "receiptId" | "encryption">,
  requester: Owner["requester"], decision: string,
  text = "That action is unavailable. Reply to your latest preview, or send NEW and a short description to start again."): Result {
  const { grantId, memberId } = requester;
  const pending = db.prepare(`SELECT 1 FROM wa_outbox WHERE grant_id = ?
    AND effect_key GLOB 'select/unavailable/*' AND state IN ('pending','sending')`).get(grantId);
  if (!pending && takeToken("unavailable:whatsapp:" + memberId, LIMITS.iteratesPerUserHour, db)) {
    queueContent(db, input.encryption, { grantId, effectKey: `select/unavailable/${input.receiptId}` as const },
      { text });
  }
  return { decision };
}

const replies: Record<string, string> = {
  busy: "Still working on that request. Send this again when the next preview arrives.",
  locked: "You already approved this version for engineering, so I can’t change it here. Ask them about the pull request, or send NEW and a short description to start another request.",
  rate_limited: rateLimitedMessage(),
  iteration_limit: "That’s enough tweaks for this request. Reply APPROVE to the preview if it looks right, or ask engineering.",
  no_preview: "You have no previews to show right now. If one is being prepared, I’ll send it here.",
  unseen_preview: "There’s no preview ready for that yet. Send REQUESTS to see your previews, then reply to the one you mean.",
  question_done: "That’s it for this question. Send ASK and another question anytime.",
  other_repository: "I can only answer questions about this project’s own repository here.",
  unsupported: "Tell me what to change and I’ll send a preview. Reply to a preview to adjust it, or with APPROVE or CLOSE. Send REQUESTS to see your previews, ASK and a question about the project, or STOP to opt out.",
};
const files = new Set(["image", "audio", "video", "document", "sticker", "location", "contacts"]);

/** Slack answers every message it accepts. Do the same, but only for an enrolled person who opted in. */
export function explain(db: DatabaseSync, input: Reply, type: string, result: Result, now = Date.now()): Result {
  const { decision } = result;
  let text: string | undefined = replies[decision];
  if (decision === "unsupported" && files.has(type)) text = "I can’t use that here. Describe the change in a text message instead.";
  // Thanks and emoji need no answer.
  else if (decision === "unsupported" && (type !== "text" || !words(input.text) || thanks.test(words(input.text)))) return result;
  if (!text) return result;
  const requester = resolveRequester(db, input.scope, input.sender, input.lookupKey, input.providerMs, now);
  if (!requester || requester.consent !== "allowed" || input.providerMs <= (requester.consentMs ?? 0) ||
      hasStopReview(db, input.scope.endpointId)) return result;
  unavailable(db, input, requester, decision, text);
  return result;
}

function applyControl(db: DatabaseSync, input: Reply, grantId: string, now: number): Result {
  const control = input.control;
  if (!control || !input.quoted || !/^[\w-]{32}$/.test(control.id)) return { decision: "invalid_action" };
  const hash = actionDigest(control.id);
  const choice = db.prepare(`
    SELECT a.outbox_id, a.run_id, a.action, a.revision, a.run_version, s.encrypted, v.commit_sha, p.mode
    FROM wa_actions a JOIN wa_outbox o ON o.id = a.outbox_id
    LEFT JOIN wa_outbox p ON p.id = a.source_id AND p.run_id = a.run_id AND p.revision = a.revision
    JOIN wa_revisions v ON v.run_id = a.run_id AND v.revision = a.revision
    LEFT JOIN wa_selections s ON s.outbox_id = o.id
    WHERE a.digest = ? AND a.used_event_id IS NULL AND a.expires_ms > ?
      AND o.endpoint_id = ? AND o.grant_id = ? AND o.wamid = ? AND o.state = 'accepted'
      AND o.delivery IS NOT 'failed'
      AND ((a.action = 'select' AND a.source_id IS NULL) OR
        (p.grant_id = o.grant_id AND p.endpoint_id = o.endpoint_id AND p.state = 'accepted'
          AND p.delivery IS NOT 'failed' AND (p.effect_key GLOB 'proof/*' OR p.effect_key GLOB 'resend/*')))
      AND ((a.action = 'select' AND o.run_id IS NULL AND o.effect_key GLOB 'select/*' AND s.expires_ms > ?)
        OR (a.action IN ('approve','close') AND p.mode = 'session' AND o.run_id = a.run_id AND o.revision = a.revision
          AND o.effect_key GLOB 'confirm/*'))
  `).get(hash, now, input.scope.endpointId, grantId, input.quoted, now);
  if (!choice || (control.kind === "list") !== (choice.action === "select")) return { decision: "invalid_action" };
  const runId = String(choice.run_id);
  const owner = authorizeRun(db, { ...input, runId }, now);
  if (!owner || owner.version !== choice.run_version || owner.revision !== choice.revision || !ready(db, owner)) {
    return { decision: "stale_action" };
  }
  const { run, revision, requester } = owner;
  const prompt = String(choice.outbox_id);
  const consumed = db.prepare(`UPDATE wa_actions SET used_event_id = ?
    WHERE digest = ? AND used_event_id IS NULL AND expires_ms > ?`).run(input.receiptId, hash, now);
  if (!consumed.changes) return { decision: "invalid_action" };
  db.prepare("UPDATE wa_actions SET expires_ms = 0 WHERE outbox_id = ? AND used_event_id IS NULL").run(prompt);
  db.prepare("UPDATE wa_media SET state = 'expired', encrypted = NULL, digest = NULL WHERE prompt_id = ? AND state = 'confirm'")
    .run(prompt);
  if (choice.action === "select") {
    const text = unseal(["selection", prompt, grantId], choice.encrypted as Uint8Array, input.encryption);
    db.prepare("DELETE FROM wa_selections WHERE outbox_id = ?").run(prompt);
    if (choice.mode !== "session" && !["desktop", "mobile"].includes(feedbackKind(text))) return { decision: "invalid_action" };
    const result = feedback(db, input, owner, text);
    audit(db, now, requester.memberId, "select", runId, result.decision, "prompt_choice");
    return result;
  }
  if (choice.action === "close") {
    db.prepare("UPDATE wa_runs SET version = version + 1, closed_ms = ? WHERE run_id = ? AND version = ?")
      .run(now, runId, owner.version);
    saveRun({ ...run, status: "exited", exitReason: "requester_closed" }, db);
    queueContent(db, input.encryption, { grantId, runId, effectKey: "exit/" + input.receiptId },
      { text: `Request #${run.prNumber} is closed in Minute.` });
    audit(db, now, requester.memberId, "close", runId, "closed", "requester_closed");
    return { decision: "closed" };
  }
  if (!run.prNumber || !/^[0-9a-f]{40}$/.test(String(choice.commit_sha))) return { decision: "unavailable" };
  // A blocked handoff wrote nothing to GitHub, so a fresh confirmation may replace it. The audit keeps both.
  const approved = db.prepare(`INSERT INTO wa_approvals(run_id, revision, event_id, approved_ms, handoff)
    VALUES (?, ?, ?, ?, 'pending') ON CONFLICT(run_id, revision) DO UPDATE
    SET event_id = excluded.event_id, approved_ms = excluded.approved_ms, handoff = 'pending'
    WHERE handoff = 'blocked'`).run(runId, revision, input.receiptId, now);
  if (!approved.changes) throw new Error("WhatsApp approval claim lost");
  audit(db, now, requester.memberId, "approve", runId, "pending", `revision_${revision}`);
  return claim(db, owner, "handoff", {
    version: owner.version + 1, revision, prNumber: run.prNumber, sha: choice.commit_sha, phase: "verify",
  });
}

/** Runs inside acceptReceipt. A bad quote or control never falls through to another request. */
export function routeReply(db: DatabaseSync, input: Reply, now = Date.now()): Result {
  const { scope, sender, lookupKey, providerMs } = input;
  const requester = resolveRequester(db, scope, sender, lookupKey, providerMs, now);
  if (!requester || requester.consent !== "allowed" || providerMs <= (requester.consentMs ?? 0) ||
      hasStopReview(db, scope.endpointId)) return { decision: "denied" };
  const { grantId, memberId } = requester;
  if (input.control) {
    const result = applyControl(db, input, grantId, now);
    if (result.decision === "invalid_action" || result.decision === "stale_action") {
      // A second tap on an already successful control is a replay, not a failure.
      if (db.prepare(`SELECT 1 FROM wa_actions a JOIN wa_outbox o ON o.id = a.outbox_id
        WHERE a.digest = ? AND a.used_event_id IS NOT NULL AND o.grant_id = ? AND o.wamid = ?`)
        .get(actionDigest(input.control.id), grantId, input.quoted ?? "")) return result;
      return unavailable(db, input, requester, result.decision);
    }
    return result;
  }
  const text = clampRequest(input.text);
  const kind = feedbackKind(text);
  // Replying to an answer continues that conversation, as it does in a Slack question thread.
  const answered = input.quoted !== undefined && Boolean(db.prepare(`SELECT 1 FROM wa_outbox
    WHERE endpoint_id = ? AND grant_id = ? AND wamid = ? AND state = 'accepted'
      AND delivery IS NOT 'failed' AND effect_key GLOB 'answer/*'`)
    .get(scope.endpointId, grantId, input.quoted));
  const followUp = answered && kind === "edit" && !parseUndo(text);
  if (answered && !followUp) return { decision: kind === "approve" ? "question_done" : "unsupported" };
  if (followUp) return startRequest(db, { ...input, text, followUp }, now);
  if (input.quoted !== undefined) {
    const quoted = db.prepare(`
      SELECT id, run_id, revision, effect_key, mode FROM wa_outbox o
      WHERE endpoint_id = ? AND grant_id = ? AND wamid = ? AND state = 'accepted' AND revision IS NOT NULL
        AND (effect_key GLOB 'proof/*' OR effect_key GLOB 'resend/*' OR effect_key GLOB 'recovery/*')
        AND o.delivery IS NOT 'failed'
    `).get(scope.endpointId, grantId, input.quoted);
    if (!quoted) return unavailable(db, input, requester, "unknown_quote");
    const owner = authorizeRun(db, { ...input, runId: String(quoted.run_id) }, now);
    if (!owner) return unavailable(db, input, requester, "denied");
    if (owner.revision !== quoted.revision) return unavailable(db, input, requester, "stale_preview");
    if (questionIn(text, playgroundById(scope.playgroundId))) return startRequest(db, { ...input, text }, now);
    if (!ready(db, owner)) return { decision: approved(db, owner) ? "locked" : "busy" };
    if ((quoted.mode === "template" || String(quoted.effect_key).startsWith("recovery/")) &&
        kind !== "desktop" && kind !== "mobile") {
      return { decision: kind === "unsupported" ? kind : "unseen_preview" };
    }
    if (kind === "approve" || kind === "close") {
      return confirm(db, input, owner, String(quoted.id), kind, now);
    }
    return feedback(db, input, owner, text);
  }

  if (questionIn(text, playgroundById(scope.playgroundId))) return startRequest(db, { ...input, text }, now);
  const browse = text.match(/^requests(?:\s+([1-9]\d{0,3}))?$/i);
  if (!browse && (kind === "unsupported" || kind === "close")) return { decision: "unsupported" };
  const page = Number(browse?.[1] ?? 1);
  const resend = Boolean(browse) || kind === "mobile" || kind === "desktop";
  // Count busy requests and ones closed after this message was written, even if only one is editable.
  const live = db.prepare(`
    SELECT count(*) AS n FROM wa_runs r JOIN runs s ON s.id = r.run_id
    WHERE r.grant_id = ? AND CASE WHEN json_valid(s.data) THEN json_extract(s.data, '$.kind') END IS NOT 'ask'
      AND (r.closed_ms >= ? OR (r.closed_ms IS NULL AND
      (s.status IN ('classifying','working','proof') OR (s.status = 'handed_off' AND s.updated_at >= ?))))
  `).get(grantId, providerMs, new Date(providerMs).toISOString());
  const startable = kind === "edit" && !parseUndo(text);
  if (startable && !live?.n) return startRequest(db, { ...input, text }, now);
  const candidates = db.prepare(`
    SELECT r.run_id AS runId, r.version, r.revision, r.pr_number AS number,
      p.id AS source, coalesce(p.updated_ms, v.created_ms) AS sent
    FROM wa_runs r JOIN runs s ON s.id = r.run_id
    JOIN wa_revisions v ON v.run_id = r.run_id AND v.revision = r.revision
    LEFT JOIN wa_outbox p ON p.id = (
      SELECT o.id FROM wa_outbox o WHERE o.run_id = r.run_id AND o.revision = r.revision
        AND o.grant_id = r.grant_id AND o.endpoint_id = ? AND o.state = 'accepted'
        AND o.mode = 'session'
        AND (o.effect_key GLOB 'proof/*' OR o.effect_key GLOB 'resend/*')
        AND o.delivery IS NOT 'failed'
      ORDER BY o.updated_ms DESC, o.rowid DESC LIMIT 1
    )
    WHERE r.grant_id = ? AND r.repo_id = ? AND r.active_job_id IS NULL AND r.closed_ms IS NULL
      AND (p.id IS NOT NULL OR ? = 1)
      AND (? = 0 OR NOT EXISTS (${unsettledPreview} AND run_id = r.run_id AND revision = r.revision))
      AND s.surface = 'whatsapp' AND s.status = 'proof' AND r.pr_number IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM wa_approvals a WHERE a.run_id = r.run_id
        AND a.revision = r.revision AND a.handoff <> 'blocked')
    ORDER BY r.pr_number DESC LIMIT 11 OFFSET ?
  `).all(scope.endpointId, grantId, scope.repoId, Number(resend), Number(resend),
    (page - 1) * 10) as (Binding & { number: number; sent: number })[];
  const choices = candidates.flatMap(candidate => {
    const owner = authorizeRun(db, { ...input, runId: candidate.runId }, now);
    return owner && ready(db, owner) ? [{ ...candidate, owner, summary: owner.run.lastSummary ?? "" }] : [];
  });
  if (!choices.length) {
    return startable ? offerNew(db, input, grantId, memberId, text, now) : { decision: resend ? "no_preview" : "unseen_preview" };
  }
  if (!browse && kind !== "approve" && live?.n === 1 && choices.length === 1 && providerMs >= choices[0].sent) {
    return feedback(db, input, choices[0].owner, text);
  }
  return choose(db, input, grantId, memberId, choices, browse || kind === "approve" ? "RESEND" : text, page, now, startable);
}
