import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { audit, interruptsOptIn, isFuture, noIdentityHold } from "./identity.js";
import { immediate } from "./schema.js";

type Preference = "allowed" | "stopped";

export function preferenceFor(text: string): Preference | undefined {
  const command = text.normalize("NFKC").trim().replace(/\s+/g, " ").replace(/[.!?,]+$/, "").trim().toLowerCase();
  if (/^(?:please )?(?:stop|stop ?all|unsubscribe|opt[ _-]?out|quit|end|cancel|remove me|stop (?:sending )?(?:messages|notifications|updates)|stop messaging me|(?:do not|don['’]t) (?:message|contact) me)(?: please)?$/.test(command)) {
    return "stopped";
  }
  if (/^(start|opt[ -]?in|subscribe)$/.test(command)) return "allowed";
  return undefined;
}

export function hasStopReview(db: DatabaseSync, endpoint: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM wa_events WHERE endpoint_id = ? AND decision = 'stop_review' LIMIT 1").get(endpoint));
}

/** Work under review waits for the operator. Only a revocation or an opt-out may cancel it. */
export function onHold(db: DatabaseSync, endpoint: string, grantId: string): boolean {
  return hasStopReview(db, endpoint) || !db.prepare(`
    SELECT 1 FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id WHERE g.id = ? AND ${noIdentityHold}
  `).get(grantId);
}

type Change = {
  contactId: string;
  decision: Preference;
  eventId: string | null;
  actor: string | null;
  effectiveMs: number;
  now: number;
};

function changeConsent(db: DatabaseSync, change: Change): string {
  const { contactId, decision, eventId, actor, effectiveMs, now } = change;
  // Meta timestamps have second precision. STOP wins if both decisions share a timestamp.
  const updated = db.prepare(`
    UPDATE wa_contacts SET consent = ?, consent_ms = ?
    WHERE id = ? AND (consent_ms IS NULL OR consent_ms < ?
      OR (consent_ms = ? AND ? = 'stopped' AND consent <> 'stopped'))
  `).run(decision, effectiveMs, contactId, effectiveMs, effectiveMs, decision);
  // A delayed STOP inside the current opt-in changes its history, even though
  // the newer START remains in force. Retire outstanding controls and sends
  // issued under the previous authorization. Older gaps have no further effect.
  if (!updated.changes && !(decision === "stopped" && interruptsOptIn(db, contactId, effectiveMs))) {
    return "stale_consent";
  }

  if (decision === "stopped") {
    // A historical interruption leaves the latest consent unchanged, so the
    // ordinary contact update trigger cannot retire earlier media prompts.
    if (!updated.changes) {
      db.prepare(`UPDATE wa_media SET state = 'expired', encrypted = NULL, digest = NULL
        WHERE state IN ('queued','running','confirm') AND grant_id IN (
          SELECT g.id FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id WHERE b.contact_id = ?
        ) AND event_id IN (SELECT id FROM wa_events WHERE provider_ms <= (
          SELECT min(effective_ms) FROM wa_consent_events
          WHERE contact_id = ? AND decision = 'allowed' AND effective_ms > ?
        ))`).run(contactId, contactId, effectiveMs);
    }
    db.prepare(`
      UPDATE wa_actions SET expires_ms = 0 WHERE used_event_id IS NULL AND outbox_id IN (
        SELECT o.id FROM wa_outbox o JOIN wa_grants g ON g.id = o.grant_id
        JOIN wa_bindings b ON b.id = g.binding_id WHERE b.contact_id = ?
      )
    `).run(contactId);
    db.prepare(`
      DELETE FROM wa_selections WHERE outbox_id IN (
        SELECT o.id FROM wa_outbox o JOIN wa_grants g ON g.id = o.grant_id
        JOIN wa_bindings b ON b.id = g.binding_id WHERE b.contact_id = ?
      )
    `).run(contactId);
    db.prepare(`
      UPDATE wa_outbox SET state = 'suppressed', updated_ms = ?, payload_ref = NULL
      WHERE state = 'pending' AND grant_id IN (
        SELECT g.id FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id WHERE b.contact_id = ?
      )
    `).run(now, contactId);
  }
  const source = eventId === null ? "operator" : "whatsapp";
  db.prepare(`
    INSERT INTO wa_consent_events(id, contact_id, event_id, actor_id, source, policy, decision, effective_ms, recorded_ms)
    VALUES (?, ?, ?, ?, ?, 'minute-updates-v1', ?, ?, ?)
  `).run(randomUUID(), contactId, eventId, actor, source, decision, effectiveMs, now);
  audit(db, now, actor, "consent", contactId, decision, source);
  return updated.changes ? decision : "consent_interrupted";
}

/** Runs inside the receipt transaction, before project authorization. */
export function inboundConsent(db: DatabaseSync, input: {
  endpoint: string; tag: Buffer; eventId: string; decision: Preference; providerMs: number; now: number;
}): string {
  const { endpoint, tag, eventId, decision, providerMs, now } = input;
  if (decision === "stopped") {
    // Retain only a keyed suppression tag for a previously unknown sender.
    db.prepare(`
      INSERT INTO wa_contacts(id, endpoint_id, sender_tag) VALUES (?, ?, ?)
      ON CONFLICT(endpoint_id, sender_tag) DO NOTHING
    `).run(randomUUID(), endpoint, tag);
  }
  const contact = db.prepare(`
    SELECT c.id, c.consent_ms, b.linked_ms, m.id AS member_id FROM wa_contacts c
    LEFT JOIN wa_bindings b ON b.contact_id = c.id AND b.revoked_ms IS NULL
    LEFT JOIN wa_members m ON m.id = b.member_id AND m.disabled_ms IS NULL
    WHERE c.endpoint_id = ? AND c.sender_tag = ?
  `).get(endpoint, tag);
  if (!contact) return "unlinked";
  if (decision === "allowed" && (!contact.member_id || providerMs <= Number(contact.linked_ms) ||
      isFuture(providerMs, now) || providerMs < now - 24 * 60 * 60_000)) return "invalid_opt_in";
  // Only an opt-out can reach here with an unusable time. It must not fall behind an opt-in from a faster clock.
  const effectiveMs = providerMs <= 0 || isFuture(providerMs, now) ? Math.max(now, Number(contact.consent_ms)) : providerMs;
  return changeConsent(db, {
    contactId: String(contact.id), actor: contact.member_id ? String(contact.member_id) : null,
    eventId, decision, effectiveMs, now,
  });
}

export function operatorStop(db: DatabaseSync, endpoint: string, binding: string, operator: string, now = Date.now()) {
  return immediate(db, () => {
    const row = db.prepare(`SELECT b.contact_id, c.consent_ms FROM wa_bindings b JOIN wa_contacts c ON c.id = b.contact_id
      WHERE b.id = ? AND b.endpoint_id = ?`).get(binding, endpoint);
    if (!row) throw new Error("Unknown binding for this endpoint");
    return changeConsent(db, {
      contactId: String(row.contact_id), actor: operator, eventId: null, decision: "stopped",
      effectiveMs: Math.max(now, Number(row.consent_ms)), now,
    });
  });
}

export function finishReview(db: DatabaseSync, endpoint: string, eventId: string, operator: string, now = Date.now()) {
  return immediate(db, () => {
    const hold = db.prepare(`
      SELECT h.binding_id, b.revoked_ms FROM wa_identity_reviews h JOIN wa_events e ON e.id = h.event_id
      LEFT JOIN wa_bindings b ON b.id = h.binding_id
      WHERE e.endpoint_id = ? AND e.id = ? AND e.decision = 'identity_review'
    `).get(endpoint, eventId);
    if (hold) {
      if (hold.binding_id && hold.revoked_ms === null) throw new Error("Unlink the affected binding before review");
      db.prepare("DELETE FROM wa_identity_reviews WHERE event_id = ?").run(eventId);
      db.prepare("UPDATE wa_events SET decision = 'identity_reviewed' WHERE id = ?").run(eventId);
      audit(db, now, operator, "review", eventId, "resolved", "identity_reviewed");
      return;
    }
    const updated = db.prepare(`
      UPDATE wa_events SET decision = 'stop_reviewed'
      WHERE id = ? AND endpoint_id = ? AND decision = 'stop_review'
    `).run(eventId, endpoint);
    if (!updated.changes) throw new Error("No pending review for this endpoint");
    audit(db, now, operator, "review", eventId, "resolved", "stop_reviewed");
  });
}
