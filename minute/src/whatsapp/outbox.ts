import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { immediate } from "./schema.js";
import { noIdentityHold } from "./identity.js";

type OutboxMessage = {
  grantId: string;
  runId?: string;
  revision?: number;
  effectKey: string;
  payloadRef: string;
  dueMs: number;
};

/** Insert a message as part of the workflow transaction that produced it. */
export function queueMessage(db: DatabaseSync, message: OutboxMessage, now = Date.now()): string {
  const queued = db.prepare(`
    INSERT INTO wa_outbox(id, endpoint_id, grant_id, run_id, revision, effect_key, payload_ref, state, due_ms, updated_ms, created_ms)
    SELECT ?, b.endpoint_id, g.id, ?, ?, ?,
      CASE WHEN c.consent = 'allowed' THEN ? END,
      CASE WHEN c.consent = 'allowed' THEN 'pending' ELSE 'suppressed' END, ?, ?, ?
    FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id
    JOIN wa_contacts c ON c.id = b.contact_id
    WHERE g.id = ?
    ON CONFLICT DO NOTHING RETURNING id
  `).get(randomUUID(), message.runId ?? null, message.revision ?? null, message.effectKey,
    message.payloadRef, message.dueMs, now, now, message.grantId);
  if (queued) return String(queued.id);
  const existing = db.prepare(`
    SELECT id, revision FROM wa_outbox WHERE grant_id = ? AND run_id IS ? AND effect_key = ?
  `).get(message.grantId, message.runId ?? null, message.effectKey);
  if (!existing || existing.revision !== (message.revision ?? null)) throw new Error("Invalid WhatsApp send intent");
  return String(existing.id);
}

type PendingMessage = {
  id: string;
  endpoint_id: string;
  grant_id: string;
  run_id: string | null;
  revision: number | null;
  payload_ref: string;
  attempts: number;
  last_user_ms: number | null;
  contact_id: string;
  created_ms: number;
  effect_key: string;
};

/** Claim a due send after the caller checks its window, template and notification policy. */
export function claimMessage(db: DatabaseSync, id: string, eligible: (message: PendingMessage) => boolean | "template", now = Date.now()) {
  return immediate(db, () => {
    const pending = db.prepare(`
      SELECT o.id, o.endpoint_id, o.grant_id, o.run_id, o.revision, o.payload_ref, o.attempts, c.last_user_ms,
        c.id AS contact_id, o.created_ms, o.effect_key
      FROM wa_outbox o JOIN wa_grants g ON g.id = o.grant_id
      JOIN wa_bindings b ON b.id = g.binding_id JOIN wa_contacts c ON c.id = b.contact_id
      JOIN wa_members m ON m.id = b.member_id JOIN wa_endpoints e ON e.id = o.endpoint_id
      LEFT JOIN wa_runs r ON r.run_id = o.run_id
      WHERE o.id = ? AND o.state = 'pending' AND o.due_ms <= ?
        AND e.id = b.endpoint_id AND e.disabled_ms IS NULL AND m.disabled_ms IS NULL
        AND b.revoked_ms IS NULL AND g.revoked_ms IS NULL AND c.consent = 'allowed'
        AND ${noIdentityHold}
        AND NOT EXISTS (SELECT 1 FROM wa_events WHERE endpoint_id = e.id AND decision = 'stop_review')
        AND c.recipient_enc IS NOT NULL AND o.payload_ref IS NOT NULL
        AND (o.revision IS NULL OR o.revision = r.revision)
    `).get(id, now) as PendingMessage | undefined;
    if (!pending) return;
    const allowed = eligible(pending);
    if (!allowed) return;
    const mode = allowed === "template" ? "template" : "session";
    const callbackId = randomUUID();
    db.prepare(`UPDATE wa_outbox SET state = 'sending', attempts = attempts + 1, updated_ms = ?,
      mode = ?, callback_id = ? WHERE id = ?`).run(now, mode, callbackId, id);
    return { ...pending, attempts: pending.attempts + 1, callbackId, mode };
  });
}

export type SendResult = { state: "accepted"; wamid: string } | { state: "failed" | "unknown" | "suppressed" }
  | { state: "retry"; delayMs?: number };

export function recordSendResult(db: DatabaseSync, id: string, attempt: number, result: SendResult, now = Date.now()): boolean {
  if (result.state === "retry") {
    if (attempt < 3) {
      const delay = Math.max(5_000 * 2 ** (attempt - 1), result.delayMs ?? 0);
      return Boolean(db.prepare(`
        UPDATE wa_outbox SET state = 'pending', due_ms = ?, updated_ms = ?, callback_id = NULL
        WHERE id = ? AND attempts = ? AND state = 'sending'
      `).run(now + delay, now, id, attempt).changes);
    }
    result = { state: "failed" };
  }
  const updated = db.prepare(`
    UPDATE wa_outbox SET state = ?, wamid = ?, updated_ms = ?,
      payload_ref = CASE WHEN ? = 'unknown' THEN payload_ref ELSE NULL END
    WHERE id = ? AND attempts = ? AND state = 'sending'
    RETURNING endpoint_id
  `).get(result.state, result.state === "accepted" ? result.wamid : null, now, result.state, id, attempt);
  if (updated && result.state === "accepted") {
    // A status without callback data can precede the HTTP response that supplies the wamid.
    const endpoint = String(updated.endpoint_id);
    const status = recordedStatus(db, endpoint, result.wamid);
    if (status) deliveryStatus(db, endpoint, result.wamid, status, undefined, now);
  }
  return Boolean(updated);
}

export function recoverInterruptedSends(db: DatabaseSync, now = Date.now()): void {
  db.prepare("UPDATE wa_outbox SET state = 'unknown', updated_ms = ? WHERE state = 'sending'").run(now);
}

function recordedStatus(db: DatabaseSync, endpoint: string, wamid: string) {
  const receipt = db.prepare("SELECT 1 FROM wa_events WHERE endpoint_id = ? AND wamid = ? AND kind = ?");
  return (["read", "delivered", "failed", "sent"] as const)
    .find(status => receipt.get(endpoint, wamid, "status:" + status));
}

/** A signed status can arrive before the send response or after a timeout. */
export function deliveryStatus(db: DatabaseSync, endpoint: string, wamid: string,
  status: "sent" | "delivered" | "read" | "failed", callbackId: string | undefined, now: number) {
  if (callbackId) {
    const linked = db.prepare(`
      UPDATE wa_outbox SET state = 'accepted', wamid = ?, payload_ref = NULL, updated_ms = ?
      WHERE endpoint_id = ? AND callback_id = ? AND state IN ('sending','unknown')
        AND NOT EXISTS (SELECT 1 FROM wa_outbox WHERE endpoint_id = ? AND wamid = ?)
    `).run(wamid, now, endpoint, callbackId, endpoint, wamid);
    // A callback can also be the first link between a timed-out send and earlier receipts.
    if (linked.changes) status = recordedStatus(db, endpoint, wamid) ?? status;
  }
  db.prepare(`UPDATE wa_outbox SET delivery = ? WHERE endpoint_id = ? AND wamid = ?
    AND (delivery IS NULL OR ? = 'read' OR (? = 'delivered' AND delivery <> 'read')
      OR (? = 'failed' AND delivery = 'sent'))`).run(status, endpoint, wamid, status, status, status);
}
