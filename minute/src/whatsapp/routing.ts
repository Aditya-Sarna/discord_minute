import type { DatabaseSync } from "node:sqlite";
import { clampRequest, LIMITS } from "../limits.js";
import { enqueue } from "../queue.js";
import { takeToken } from "../rate-limit.js";
import { saveRun } from "../store.js";
import { parseTurn } from "../turns.js";
import { previewContent, queueContent } from "./adapter.js";
import { hasStopReview } from "./consent.js";
import { authorizeRun, type RequesterInput } from "./events.js";
import { resolveRequester } from "./identity.js";

type Reply = RequesterInput & {
  receiptId: string; encryption: Buffer; text: string; quoted: string;
};
type Owner = NonNullable<ReturnType<typeof authorizeRun>>;
type Result = { decision: string; jobId?: string };
function ready(db: DatabaseSync, owner: Owner) {
  return !owner.activeJobId && owner.run.status === "proof" && owner.revision > 0 &&
    !db.prepare("SELECT 1 FROM wa_approvals WHERE run_id = ? AND revision = ? AND handoff <> 'blocked'")
      .get(owner.run.id, owner.revision);
}

export function feedbackKind(text: string) {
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

function claim(db: DatabaseSync, owner: Owner, type: "iterate", payload: unknown) {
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

function feedback(db: DatabaseSync, input: Reply, owner: Owner, text: string): Result {
  const { run, revision, requester } = owner;
  const kind = feedbackKind(text);
  if (kind !== "edit" && kind !== "desktop" && kind !== "mobile") return { decision: "unsupported" };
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
function unavailable(db: DatabaseSync, input: Pick<Reply, "receiptId" | "encryption">,
  requester: Owner["requester"], decision: string): Result {
  const { grantId, memberId } = requester;
  const pending = db.prepare(`SELECT 1 FROM wa_outbox WHERE grant_id = ?
    AND effect_key GLOB 'select/unavailable/*' AND state IN ('pending','sending')`).get(grantId);
  if (!pending && takeToken("unavailable:whatsapp:" + memberId, LIMITS.iteratesPerUserHour, db)) {
    queueContent(db, input.encryption, { grantId, effectKey: `select/unavailable/${input.receiptId}` as const },
      { text: "That action is unavailable. Reply to your latest preview or send NEW with a fresh request." });
  }
  return { decision };
}

export function routeReply(db: DatabaseSync, input: Reply, now = Date.now()): Result {
  const { scope, sender, lookupKey, providerMs } = input;
  const requester = resolveRequester(db, scope, sender, lookupKey, providerMs, now);
  if (!requester || requester.consent !== "allowed" || providerMs <= (requester.consentMs ?? 0) ||
      hasStopReview(db, scope.endpointId)) return { decision: "denied" };
  const { grantId } = requester;
  const text = clampRequest(input.text);
  const kind = feedbackKind(text);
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
  if (!ready(db, owner)) return { decision: "busy" };
  if ((quoted.mode === "template" || String(quoted.effect_key).startsWith("recovery/")) &&
      kind !== "desktop" && kind !== "mobile") {
    return { decision: "unsupported" };
  }
  return feedback(db, input, owner, text);
}
