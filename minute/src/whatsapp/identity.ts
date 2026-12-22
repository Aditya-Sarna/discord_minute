import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { immediate } from "./schema.js";

export type Destination = { appId: string; wabaId: string; phoneNumberId: string };
export type Scope = { endpointId: string; playgroundId: string; repoId: string };
export type VerifiedSender = Destination & { bsuid: string };
export type IdentityKeys = { lookup: Buffer; encryption: Buffer };
export const receiptHorizonMs = 30 * 86_400_000;
/** Meta's clock can run ahead of this host. Accept a small difference and keep the original time for ordering. */
export const clockSkewMs = 5 * 60_000;
export const isFuture = (ms: number, now = Date.now()) => ms > now + clockSkewMs;

export function identityKeys(env: NodeJS.ProcessEnv): IdentityKeys {
  const lookup = env.WHATSAPP_LOOKUP_KEY ?? "";
  const encryption = env.WHATSAPP_ENCRYPTION_KEY ?? "";
  if (![lookup, encryption].every(key => /^[a-f0-9]{64}$/i.test(key)) ||
      lookup.toLowerCase() === encryption.toLowerCase()) {
    throw new Error("Configure two distinct 32-byte WhatsApp identity keys in hex");
  }
  return { lookup: Buffer.from(lookup, "hex"), encryption: Buffer.from(encryption, "hex") };
}

export function endpointId(db: DatabaseSync, destination: Destination): string | undefined {
  return db.prepare(`
    SELECT id FROM wa_endpoints WHERE app_id = ? AND waba_id = ?
      AND phone_number_id = ? AND disabled_ms IS NULL
  `).get(destination.appId, destination.wabaId, destination.phoneNumberId)?.id as string | undefined;
}

export function senderTag(endpoint: string, bsuid: string, key: Buffer): Buffer | undefined {
  if (!/^[\x21-\x7E]{1,256}$/.test(bsuid)) return undefined;
  return createHmac("sha256", key).update(JSON.stringify([endpoint, bsuid])).digest();
}

export function seal(context: string[], value: string, key: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(context)));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), ciphertext]);
}

export function unseal(context: string[], value: Uint8Array, key: Buffer): string {
  if (value.length < 30 || value[0] !== 1) throw new Error("Invalid WhatsApp ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(1, 13));
  decipher.setAAD(Buffer.from(JSON.stringify(context)));
  decipher.setAuthTag(value.subarray(13, 29));
  return Buffer.concat([decipher.update(value.subarray(29)), decipher.final()]).toString("utf8");
}

export function audit(db: DatabaseSync, at: number, actor: string | null, action: string,
  target: string | null, result: string, reason: string): void {
  db.prepare("INSERT INTO wa_audit VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), at, actor, action, target, result, reason);
}

export function issueInvitation(db: DatabaseSync, endpoint: string, directorySubject: string, operator: string, now = Date.now()) {
  if (!directorySubject.trim() || directorySubject.length > 256) throw new Error("Invalid directory subject");
  const token = randomBytes(24).toString("base64url");
  const expiresMs = now + 10 * 60_000;
  return immediate(db, () => {
    if (!db.prepare("SELECT id FROM wa_endpoints WHERE id = ? AND disabled_ms IS NULL").get(endpoint)) {
      throw new Error("WhatsApp endpoint is unavailable");
    }
    db.prepare("INSERT INTO wa_members(id, directory_subject) VALUES (?, ?) ON CONFLICT(directory_subject) DO NOTHING")
      .run(randomUUID(), directorySubject);
    const member = db.prepare("SELECT id FROM wa_members WHERE directory_subject = ? AND disabled_ms IS NULL")
      .get(directorySubject)?.id as string | undefined;
    if (!member) throw new Error("WhatsApp member is disabled");
    db.prepare("UPDATE wa_invites SET void_ms = ? WHERE endpoint_id = ? AND member_id = ? AND used_ms IS NULL AND void_ms IS NULL")
      .run(now, endpoint, member);
    db.prepare("INSERT INTO wa_invites(digest, endpoint_id, member_id, expires_ms) VALUES (?, ?, ?, ?)")
      .run(createHash("sha256").update(token).digest(), endpoint, member, expiresMs);
    audit(db, now, operator, "invite", member, "allowed", "issued");
    return { memberId: member, token, expiresMs };
  });
}

function takeLinkAttempt(db: DatabaseSync, endpoint: string, tag: Buffer, now: number): boolean {
  const prefix = "whatsapp-link:";
  const cutoff = now - 10 * 60_000;
  db.prepare("DELETE FROM rate_events WHERE key GLOB 'whatsapp-link:*' AND ts <= ?").run(cutoff);
  const endpointKey = prefix + endpoint;
  const senderKey = endpointKey + ":" + tag.toString("hex");
  const count = db.prepare("SELECT count(*) AS n FROM rate_events WHERE key = ? AND ts > ?");
  if (Number(count.get(endpointKey, cutoff)?.n) >= 50 || Number(count.get(senderKey, cutoff)?.n) >= 5) return false;
  db.prepare("INSERT INTO rate_events(key, ts) VALUES (?, ?), (?, ?)").run(endpointKey, now, senderKey, now);
  return true;
}

/** Call from the verified inbound receipt transaction. */
export function redeemInvitation(db: DatabaseSync, sender: VerifiedSender, token: string, keys: IdentityKeys, now = Date.now()): string | undefined {
  const endpoint = endpointId(db, sender);
  const tag = endpoint && senderTag(endpoint, sender.bsuid, keys.lookup);
  if (!endpoint || !tag || !takeLinkAttempt(db, endpoint, tag, now) || !/^[A-Za-z0-9_-]{32}$/.test(token)) return undefined;
  const digest = createHash("sha256").update(token).digest();
  const invitation = db.prepare(`
    UPDATE wa_invites SET used_ms = ?
      WHERE digest = ? AND endpoint_id = ? AND used_ms IS NULL AND void_ms IS NULL
        AND expires_ms > ? AND EXISTS (
          SELECT 1 FROM wa_members WHERE id = wa_invites.member_id AND disabled_ms IS NULL
        )
      RETURNING member_id
  `).get(now, digest, endpoint, now);
  if (!invitation) return undefined;
  const member = String(invitation.member_id);
  const contact = db.prepare("SELECT id FROM wa_contacts WHERE endpoint_id = ? AND sender_tag = ?").get(endpoint, tag);
  const contactId = contact ? String(contact.id) : randomUUID();
  const conflict = db.prepare(`
    SELECT 1 FROM wa_bindings WHERE endpoint_id = ? AND revoked_ms IS NULL AND (contact_id = ? OR member_id = ?)
  `).get(endpoint, contactId, member);
  if (conflict) {
    audit(db, now, null, "link", member, "denied", "binding_exists");
    return undefined;
  }
  const encrypted = seal([endpoint, contactId], sender.bsuid, keys.encryption);
  db.prepare(`
    INSERT INTO wa_contacts(id, endpoint_id, sender_tag, recipient_enc) VALUES (?, ?, ?, ?)
    ON CONFLICT(endpoint_id, sender_tag) DO UPDATE SET recipient_enc = excluded.recipient_enc
  `).run(contactId, endpoint, tag, encrypted);
  const binding = randomUUID();
  db.prepare("INSERT INTO wa_bindings(id, endpoint_id, contact_id, member_id, linked_ms) VALUES (?, ?, ?, ?, ?)")
    .run(binding, endpoint, contactId, member, now);
  audit(db, now, member, "link", binding, "allowed", "bound");
  return binding;
}

// consent_ms orders preferences. Authorization starts at the first START on
// this binding after the most recent STOP, even if callbacks arrived out of order.
const consentStart = `coalesce((
  SELECT min(opt.effective_ms) FROM wa_consent_events opt
  WHERE opt.contact_id = c.id AND opt.decision = 'allowed' AND c.consent = 'allowed'
    AND opt.effective_ms > b.linked_ms AND opt.effective_ms > coalesce((
      SELECT max(stop.effective_ms) FROM wa_consent_events stop
      WHERE stop.contact_id = c.id AND stop.decision = 'stopped'
    ), 0)
), c.consent_ms)`;

export function interruptsOptIn(db: DatabaseSync, contact: string, stopMs: number) {
  return Boolean(db.prepare(`
    SELECT 1 FROM wa_contacts c JOIN wa_bindings b ON b.contact_id = c.id
    WHERE c.id = ? AND b.revoked_ms IS NULL AND c.consent = 'allowed'
      AND c.consent_ms > ? AND ${consentStart} <= ?
  `).get(contact, stopMs, stopMs));
}

// Use the binding alias b in authorization, delivery and polling queries.
// Without a verified sender, the operator must resolve the endpoint-wide hold.
export const noIdentityHold = `NOT EXISTS (
  SELECT 1 FROM wa_identity_reviews h JOIN wa_events e ON e.id = h.event_id
  WHERE e.endpoint_id = b.endpoint_id AND (h.binding_id IS NULL OR h.binding_id = b.id)
)`;

export function holdIdentityChange(db: DatabaseSync, endpoint: string, event: string,
  tag: Buffer | undefined, providerMs: number, now: number) {
  const binding = tag && db.prepare(`
    SELECT b.id, b.linked_ms FROM wa_bindings b JOIN wa_contacts c ON c.id = b.contact_id
    WHERE b.endpoint_id = ? AND c.sender_tag = ? AND b.revoked_ms IS NULL
  `).get(endpoint, tag);
  // An earlier identity notice cannot invalidate a fresh link.
  if (binding && providerMs > 0 && providerMs < Number(binding.linked_ms)) return "stale_identity";
  db.prepare("INSERT INTO wa_identity_reviews(event_id, binding_id) VALUES (?, ?)")
    .run(event, binding?.id ?? null);
  audit(db, now, null, "identity", event, "held", binding ? "identity_changed" : "unresolved_identity");
  return "identity_review";
}

export function resolveRequester(db: DatabaseSync, scope: Scope, sender: VerifiedSender, lookupKey: Buffer, providerMs: number, now = Date.now()) {
  const endpoint = endpointId(db, sender);
  const tag = endpoint && senderTag(endpoint, sender.bsuid, lookupKey);
  if (endpoint !== scope.endpointId || !tag || !Number.isSafeInteger(providerMs) || isFuture(providerMs, now) ||
      providerMs <= now - receiptHorizonMs) return undefined;
  return db.prepare(`
    SELECT g.id AS grantId, b.id AS bindingId, m.id AS memberId, c.id AS contactId,
      c.consent, c.last_user_ms AS lastUserMs, ${consentStart} AS consentMs
    FROM wa_grants g
    JOIN wa_bindings b ON b.id = g.binding_id
    JOIN wa_members m ON m.id = b.member_id
    JOIN wa_contacts c ON c.id = b.contact_id AND c.endpoint_id = b.endpoint_id
    WHERE c.endpoint_id = ? AND c.sender_tag = ? AND g.playground_id = ? AND g.repo_id = ?
      AND g.revoked_ms IS NULL AND b.revoked_ms IS NULL AND m.disabled_ms IS NULL
      AND g.granted_ms < ? AND b.linked_ms < ? AND ${noIdentityHold}
  `).get(endpoint, tag, scope.playgroundId, scope.repoId, providerMs, providerMs) as {
    grantId: string; bindingId: string; memberId: string; contactId: string;
    consent: "unknown" | "allowed" | "stopped"; consentMs: number | null; lastUserMs: number | null;
  } | undefined;
}

export function grantRequester(db: DatabaseSync, scope: Scope, binding: string, operator: string, now = Date.now()): string {
  return immediate(db, () => {
    const allowed = db.prepare(`
      SELECT 1 FROM wa_bindings b JOIN wa_members m ON m.id = b.member_id
      JOIN wa_endpoints e ON e.id = b.endpoint_id
      WHERE b.id = ? AND e.id = ? AND e.disabled_ms IS NULL
        AND m.disabled_ms IS NULL AND b.revoked_ms IS NULL AND ${noIdentityHold}
    `).get(binding, scope.endpointId);
    if (!allowed) throw new Error("WhatsApp binding is unavailable");
    const existing = db.prepare("SELECT id, repo_id FROM wa_grants WHERE binding_id = ? AND playground_id = ? AND revoked_ms IS NULL")
      .get(binding, scope.playgroundId);
    if (existing?.repo_id === scope.repoId) return String(existing.id);
    if (existing) throw new Error("Revoke the prior WhatsApp grant before changing the repository");
    const grant = randomUUID();
    db.prepare("INSERT INTO wa_grants(id, binding_id, playground_id, repo_id, granted_ms) VALUES (?, ?, ?, ?, ?)")
      .run(grant, binding, scope.playgroundId, scope.repoId, now);
    audit(db, now, operator, "grant", grant, "allowed", "requester");
    return grant;
  });
}

function invalidateGrant(db: DatabaseSync, grant: string, now: number): void {
  db.prepare("DELETE FROM wa_selections WHERE outbox_id IN (SELECT id FROM wa_outbox WHERE grant_id = ?)").run(grant);
  db.prepare("UPDATE wa_grants SET revoked_ms = ? WHERE id = ? AND revoked_ms IS NULL").run(now, grant);
  db.prepare("UPDATE wa_runs SET version = version + 1, closed_ms = ? WHERE grant_id = ? AND closed_ms IS NULL").run(now, grant);
  db.prepare("UPDATE wa_actions SET expires_ms = min(expires_ms, ?) WHERE run_id IN (SELECT run_id FROM wa_runs WHERE grant_id = ?)")
    .run(now, grant);
  db.prepare(`
    UPDATE wa_approvals SET handoff = CASE WHEN EXISTS (
      SELECT 1 FROM wa_events e JOIN jobs j ON j.id = e.job_id WHERE e.id = wa_approvals.event_id
        AND CASE WHEN json_valid(j.payload) THEN coalesce(json_extract(j.payload, '$.phase'), '') <> 'verify'
          ELSE 1 END
    ) THEN 'unknown' ELSE 'blocked' END
    WHERE handoff = 'pending' AND run_id IN (SELECT run_id FROM wa_runs WHERE grant_id = ?)
  `)
    .run(grant);
  db.prepare("UPDATE wa_outbox SET state = 'suppressed', updated_ms = ?, payload_ref = NULL WHERE grant_id = ? AND state = 'pending'")
    .run(now, grant);
}

export function revokeRequester(db: DatabaseSync, scope: Scope, grant: string, operator: string, now = Date.now()): boolean {
  return immediate(db, () => {
    const allowed = db.prepare(`
      SELECT 1 FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id
      WHERE g.id = ? AND b.endpoint_id = ? AND g.playground_id = ? AND g.repo_id = ? AND g.revoked_ms IS NULL
    `).get(grant, scope.endpointId, scope.playgroundId, scope.repoId);
    if (!allowed) return false;
    invalidateGrant(db, grant, now);
    audit(db, now, operator, "revoke", grant, "allowed", "grant_revoked");
    return true;
  });
}

export function unlinkSender(db: DatabaseSync, endpoint: string, binding: string, operator: string, now = Date.now()): boolean {
  return immediate(db, () => {
    const row = db.prepare(`
      UPDATE wa_bindings SET revoked_ms = ? WHERE id = ? AND endpoint_id = ? AND revoked_ms IS NULL
      RETURNING member_id, contact_id
    `).get(now, binding, endpoint);
    if (!row) return false;
    for (const grant of db.prepare("SELECT id FROM wa_grants WHERE binding_id = ? AND revoked_ms IS NULL").all(binding)) {
      invalidateGrant(db, String(grant.id), now);
    }
    db.prepare("UPDATE wa_invites SET void_ms = ? WHERE endpoint_id = ? AND member_id = ? AND used_ms IS NULL AND void_ms IS NULL")
      .run(now, endpoint, String(row.member_id));
    db.prepare(`
      UPDATE wa_contacts SET recipient_enc = NULL, last_user_ms = NULL,
        consent = CASE WHEN consent = 'stopped' THEN 'stopped' ELSE 'unknown' END,
        consent_ms = CASE WHEN consent = 'stopped' THEN consent_ms ELSE NULL END
      WHERE id = ?
    `).run(String(row.contact_id));
    audit(db, now, operator, "unlink", binding, "allowed", "binding_revoked");
    return true;
  });
}

export function disableMember(db: DatabaseSync, member: string, operator: string, now = Date.now()): boolean {
  return immediate(db, () => {
    if (!db.prepare("UPDATE wa_members SET disabled_ms = ? WHERE id = ? AND disabled_ms IS NULL").run(now, member).changes) {
      return false;
    }
    for (const row of db.prepare(`
      SELECT g.id FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id
      WHERE b.member_id = ? AND g.revoked_ms IS NULL
    `).all(member)) {
      invalidateGrant(db, String(row.id), now);
    }
    db.prepare("UPDATE wa_invites SET void_ms = ? WHERE member_id = ? AND used_ms IS NULL AND void_ms IS NULL").run(now, member);
    db.prepare(`
      UPDATE wa_contacts SET recipient_enc = NULL, last_user_ms = NULL,
        consent = CASE WHEN consent = 'stopped' THEN 'stopped' ELSE 'unknown' END,
        consent_ms = CASE WHEN consent = 'stopped' THEN consent_ms ELSE NULL END
      WHERE id IN (SELECT contact_id FROM wa_bindings WHERE member_id = ? AND revoked_ms IS NULL)
    `).run(member);
    db.prepare("UPDATE wa_bindings SET revoked_ms = ? WHERE member_id = ? AND revoked_ms IS NULL").run(now, member);
    audit(db, now, operator, "disable", member, "allowed", "member_disabled");
    return true;
  });
}
