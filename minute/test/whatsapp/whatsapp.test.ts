import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { closeDb, openDb } from "../../src/db.js";
import { acceptReceipt, authorizeRun, startRequest } from "../../src/whatsapp/events.js";
import { grantRequester, identityKeys, issueInvitation, redeemInvitation, revokeRequester, unlinkSender } from "../../src/whatsapp/identity.js";
import { claimMessage, queueMessage, recordSendResult, recoverInterruptedSends } from "../../src/whatsapp/outbox.js";
import { migrateWhatsApp } from "../../src/whatsapp/schema.js";

const destination = { appId: "100", wabaId: "200", phoneNumberId: "300" };
const sender = { ...destination, bsuid: "US.00042" };
const scope = { endpointId: "endpoint", playgroundId: "site", repoId: "1001" };
const now = 1_800_000_000_000;
const keys = identityKeys({ WHATSAPP_LOOKUP_KEY: "12".repeat(32), WHATSAPP_ENCRYPTION_KEY: "23".repeat(32) });

test("WhatsApp migration is atomic and repeatable over an existing database", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE jobs (id TEXT PRIMARY KEY);
      CREATE TABLE runs (id TEXT PRIMARY KEY);
      INSERT INTO runs VALUES ('legacy');
      CREATE TABLE wa_outbox (preexisting TEXT);
    `);
    assert.throws(() => migrateWhatsApp(db), /already exists/);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'wa_contacts'").get(), undefined);
    db.exec("DROP TABLE wa_outbox");
    migrateWhatsApp(db);
    migrateWhatsApp(db);
    assert.equal(db.prepare("SELECT count(*) AS count FROM wa_schema_versions").get()?.count, 7);
    assert.equal(db.prepare("SELECT id FROM runs").get()?.id, "legacy");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

test("a receipt can enroll once, and revoked or replacement grants cannot authorize an old run", () => {
  const db = openDb(":memory:");
  try {
    db.exec(`
      INSERT INTO wa_endpoints VALUES ('endpoint', '100', '200', '300', NULL);
      INSERT INTO wa_endpoints VALUES ('other', '100', '200', '301', NULL);
    `);
    const invite = issueInvitation(db, scope.endpointId, "directory/member", "operator", now);
    const event = { ...destination, kind: "inbound" as const, providerMs: now, wamid: "wamid.link" };
    assert.throws(() => acceptReceipt(db, event, () => {
      assert.ok(redeemInvitation(db, sender, invite.token, keys, now));
      throw new Error("temporary");
    }, now), /temporary/);
    assert.equal(db.prepare("SELECT used_ms FROM wa_invites").get()?.used_ms, null);
    assert.equal(acceptReceipt(db, { ...event, phoneNumberId: "301" }, () => {
      assert.equal(redeemInvitation(db, { ...sender, phoneNumberId: "301" }, invite.token, keys, now), undefined);
      return { decision: "denied" };
    }, now), "recorded");
    let binding: string | undefined;
    assert.equal(acceptReceipt(db, event, () => {
      binding = redeemInvitation(db, sender, invite.token, keys, now);
      assert.ok(binding);
      return { decision: "linked" };
    }, now), "recorded");
    assert.equal(acceptReceipt(db, event, () => assert.fail("replayed receipt"), now), "duplicate");
    assert.ok(binding);
    const grant = grantRequester(db, scope, binding, "operator", now);
    const contact = db.prepare("SELECT id, recipient_enc FROM wa_contacts").get();
    assert.ok(contact?.recipient_enc instanceof Uint8Array);
    assert.equal(Buffer.from(contact.recipient_enc).includes(sender.bsuid), false);
    const run = {
      id: "run", threadId: "run", channelId: contact.id, requesterId: invite.memberId,
      status: "proof", surface: "whatsapp", playgroundId: "site", kind: "tweak",
    };
    db.prepare("INSERT INTO runs VALUES ('run', 'proof', 'whatsapp', 'run', NULL, 'site', ?, '')")
      .run(JSON.stringify(run));
    db.prepare(`
      INSERT INTO wa_runs (run_id, start_event_id, grant_id, repo_id)
      VALUES ('run', (SELECT id FROM wa_events WHERE decision = 'linked'), ?, '1001')
    `).run(grant);
    const input = { scope, sender, lookupKey: keys.lookup, providerMs: now + 1000, runId: "run" };
    assert.equal(authorizeRun(db, input, now + 1000)?.run.id, "run");
    assert.equal(authorizeRun(db, { ...input, sender: { ...sender, bsuid: "US.42" } }, now + 1000), undefined);
    assert.equal(authorizeRun(db, { ...input, scope: { ...scope, repoId: "other" } }, now + 1000), undefined);
    assert.equal(authorizeRun(db, { ...input, providerMs: now }, now + 1000), undefined);

    db.exec("UPDATE wa_contacts SET consent = 'allowed'");
    const start = { ...event, providerMs: now + 1000, wamid: "wamid.start" };
    assert.equal(acceptReceipt(db, start, receipt => startRequest(db, {
      scope, sender, lookupKey: keys.lookup, providerMs: start.providerMs, receiptId: receipt.id, text: "Make the header navy",
    }, start.providerMs), start.providerMs), "recorded");
    assert.equal(acceptReceipt(db, start, () => assert.fail("duplicated start"), start.providerMs), "duplicate");
    const created = db.prepare(`
      SELECT s.surface, json_extract(s.data, '$.kind') AS kind, j.status
      FROM wa_events e JOIN jobs j ON j.id = e.job_id JOIN runs s ON s.id = j.run_id
      WHERE e.wamid = ?
    `).get(start.wamid);
    assert.equal(created?.surface, "whatsapp");
    assert.equal(created?.kind, "tweak");
    assert.equal(created?.status, "queued");
    const message = { grantId: grant, runId: "run", effectKey: "status/1", payloadRef: "payload", dueMs: now };
    const first = queueMessage(db, message, now);
    assert.equal(queueMessage(db, message, now), first);
    assert.equal(claimMessage(db, first, () => false, now), undefined);
    assert.equal(claimMessage(db, first, () => true, now)?.attempts, 1);
    assert.equal(claimMessage(db, first, () => true, now), undefined);
    recoverInterruptedSends(db, now);
    assert.equal(recordSendResult(db, first, 1, { state: "accepted", wamid: "wamid.sent" }, now), false);
    assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE id = ?").get(first)?.state, "unknown");
    const second = queueMessage(db, { ...message, effectKey: "status/2" }, now);
    assert.equal(revokeRequester(db, scope, grant, "operator", now + 1500), true);
    assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE id = ?").get(second)?.state, "suppressed");
    assert.equal(authorizeRun(db, input, now + 1500), undefined);
    assert.notEqual(grantRequester(db, scope, binding, "operator", now + 1501), grant);
    assert.equal(authorizeRun(db, { ...input, providerMs: now + 2000 }, now + 2000), undefined);
    db.exec("UPDATE wa_contacts SET consent = 'stopped'");
    assert.equal(unlinkSender(db, scope.endpointId, binding, "operator", now + 3000), true);
    const unlinked = db.prepare("SELECT consent, recipient_enc FROM wa_contacts").get();
    assert.equal(unlinked?.consent, "stopped");
    assert.equal(unlinked?.recipient_enc, null);
  } finally {
    closeDb();
  }
});
