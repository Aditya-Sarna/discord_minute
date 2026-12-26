import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { playgroundById } from "../config.js";
import { clampRequest, LIMITS } from "../limits.js";
import { enqueue } from "../queue.js";
import { takeToken } from "../rate-limit.js";
import { saveRun } from "../store.js";
import type { Run } from "../types.js";
import { immediate } from "./schema.js";
import { hasStopReview } from "./consent.js";
import { questionIn } from "./question.js";
import { endpointId, resolveRequester, type Scope, type VerifiedSender, type Destination } from "./identity.js";

export type Receipt = Destination & {
  kind: "inbound" | "status:sent" | "status:delivered" | "status:read" | "status:failed";
  wamid: string;
  providerMs: number;
};

/** Authenticate and normalize the provider event before calling this function. */
export function acceptReceipt(
  db: DatabaseSync, event: Receipt,
  apply: (receipt: { id: string; endpointId: string }) => { decision: string; jobId?: string },
  now = Date.now(),
  reconcileDuplicateStatus?: (endpoint: string) => void,
): "recorded" | "duplicate" | "ignored" {
  if (!/^wamid\.[!-~]{1,506}$/.test(event.wamid) || !Number.isSafeInteger(event.providerMs) || event.providerMs < 0) {
    return "ignored";
  }
  return immediate(db, () => {
    const endpoint = endpointId(db, event);
    if (!endpoint) return "ignored";
    const id = randomUUID();
    const inserted = db.prepare(`
      INSERT INTO wa_events (id, endpoint_id, kind, wamid, provider_ms, received_ms, decision)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
      ON CONFLICT(endpoint_id, kind, wamid) DO NOTHING
    `).run(id, endpoint, event.kind, event.wamid, event.providerMs, now);
    if (!inserted.changes) {
      // A retry may carry the missing correlation ID. Never replay commands,
      // create a second receipt or leave reconciliation outside this transaction.
      if (event.kind !== "inbound") reconcileDuplicateStatus?.(endpoint);
      return "duplicate";
    }
    const { decision, jobId } = apply({ id, endpointId: endpoint });
    db.prepare("UPDATE wa_events SET decision = ?, job_id = ? WHERE id = ?")
      .run(decision, jobId ?? null, id);
    return "recorded";
  });
}

/** Resolve membership and ownership within the transaction that will claim the action. */
export type RequesterInput = { scope: Scope; sender: VerifiedSender; lookupKey: Buffer; providerMs: number };

export function authorizeRun(db: DatabaseSync, input: RequesterInput & { runId: string }, now = Date.now()) {
  const requester = resolveRequester(db, input.scope, input.sender, input.lookupKey, input.providerMs, now);
  if (!requester || requester.consent === "stopped" || hasStopReview(db, input.scope.endpointId)) return undefined;
  const owner = ownedRun(db, input.scope, requester, input.runId);
  return owner?.closedMs === null ? owner : undefined;
}

/** Terminal notifications also need ownership checks after a request has closed. */
export function ownedRun(db: DatabaseSync, scope: Scope, requester: NonNullable<ReturnType<typeof resolveRequester>>,
  runId: string) {
  const row = db.prepare(`
    SELECT r.version, r.revision, r.active_job_id, r.pr_number, r.closed_ms, s.data, s.status
    FROM wa_runs r JOIN runs s ON s.id = r.run_id
    WHERE r.run_id = ? AND r.grant_id = ? AND r.repo_id = ?
      AND s.surface = 'whatsapp' AND s.thread_id = r.run_id AND s.playground_id = ? AND s.pr_number IS r.pr_number
  `).get(runId, requester.grantId, scope.repoId, scope.playgroundId);
  if (!row) return undefined;
  let run: Run | null;
  try {
    run = JSON.parse(String(row.data)) as Run | null;
  } catch {
    return undefined;
  }
  if (!run || run.surface !== "whatsapp" || run.id !== runId || run.threadId !== run.id ||
      run.channelId !== requester.contactId || run.requesterId !== requester.memberId ||
      run.playgroundId !== scope.playgroundId || run.status !== row.status ||
      (run.kind !== "tweak" && !(run.kind === "ask" && row.revision === 0 && row.pr_number === null)) ||
      (run.prNumber ?? null) !== row.pr_number || (row.pr_number !== null && run.branch !== run.id)) {
    return undefined;
  }
  return {
    run, requester, version: Number(row.version), revision: Number(row.revision),
    activeJobId: row.active_job_id as string | null, closedMs: row.closed_ms as number | null,
  };
}

/** Call in acceptReceipt after verifying that the text starts a new request. */
export function startRequest(db: DatabaseSync, input: RequesterInput & {
  receiptId: string; text: string; followUp?: boolean;
}, now = Date.now()): { decision: string; jobId?: string } {
  const requester = resolveRequester(db, input.scope, input.sender, input.lookupKey, input.providerMs, now);
  if (!requester || requester.consent !== "allowed" || hasStopReview(db, input.scope.endpointId) ||
      (requester.consentMs !== null && input.providerMs <= requester.consentMs)) return { decision: "denied" };
  const text = clampRequest(input.text);
  if (!text) return { decision: "empty_request" };
  const receipt = db.prepare(`
    SELECT id FROM wa_events
    WHERE id = ? AND endpoint_id = ? AND provider_ms = ? AND decision = 'pending' AND kind = 'inbound'
  `).get(input.receiptId, input.scope.endpointId, input.providerMs);
  if (!receipt) return { decision: "invalid_receipt" };
  const question = questionIn(text, playgroundById(input.scope.playgroundId)) ??
    (input.followUp ? { text, allowed: true } : undefined);
  if (question && !question.allowed) return { decision: "other_repository" };
  const [quota, limit] = input.followUp ? ["iterate", LIMITS.iteratesPerUserHour] as const : ["start", LIMITS.jobsPerUserHour] as const;
  if (!takeToken(`${quota}:whatsapp:${requester.memberId}`, limit, db)) return { decision: "rate_limited" };
  const id = `minute-${randomUUID()}`;
  const timestamp = new Date(now).toISOString();
  saveRun({
    id, surface: "whatsapp", channelId: requester.contactId, threadId: id, parentMessageId: input.receiptId,
    requesterId: requester.memberId, requesterName: "WhatsApp requester", playgroundId: input.scope.playgroundId,
    request: question?.text ?? text, originalAsk: text, status: "classifying", branch: id, kind: question ? "ask" : "tweak",
    createdAt: timestamp, updatedAt: timestamp,
  }, db);
  const jobId = enqueue("start", id, {}, 0, db);
  db.prepare(`
    INSERT INTO wa_runs(run_id, start_event_id, grant_id, repo_id, version, active_job_id) VALUES (?, ?, ?, ?, 1, ?)
  `).run(id, input.receiptId, requester.grantId, input.scope.repoId, jobId);
  return { decision: "queued", jobId };
}
