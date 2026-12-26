import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { closeDb, openDb } from "../../src/db.js";
import { log } from "../../src/logger.js";
import { pilot } from "./preview-fixture.js";
import { change, config, fixture, message, path, payload, scope, sender, signature, time } from "./fixture.js";
import { finishReview, operatorStop } from "../../src/whatsapp/consent.js";
import { grantRequester, issueInvitation, revokeRequester, unlinkSender } from "../../src/whatsapp/identity.js";
import { claimMessage, queueMessage, recordSendResult } from "../../src/whatsapp/outbox.js";
import { grantsMismatch } from "../../src/whatsapp/runtime.js";
import { migrateWhatsApp } from "../../src/whatsapp/schema.js";
import { registerWhatsAppWebhook } from "../../src/whatsapp/webhook.js";

test("GET returns only a correctly verified challenge and rejects duplicate parameters", async t => {
  const { app } = fixture(t);
  const query = "?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=00129";
  const response = await app.inject(path + query);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, "00129");
  assert.match(response.headers["content-type"] as string, /^text\/plain/);
  for (const invalid of [query.replace("subscribe", "x"), query.replace("test-verify", "wrong"),
    query + "&hub.verify_token=test-verify", query + "&hub.challenge=1", "?hub.mode=subscribe&hub.verify_token=test-verify"]) {
    assert.ok((await app.inject(path + invalid)).statusCode >= 400);
  }
});

test("only authenticated raw JSON reaches storage and the GitHub parser stays scoped", async t => {
  const { db, app, post } = fixture(t);
  const raw = JSON.stringify(payload(message("one", "☕ café")), null, 2) + "\n";
  const missing = await app.inject({ method: "POST", url: path, payload: payload() });
  assert.equal(missing.statusCode, 401);
  for (const sig of ["sha256=bad", signature(raw.trim()), "sha256=" + "00".repeat(32), signature(raw) + ", " + signature(raw)]) {
    assert.equal((await post(raw, sig)).statusCode, 401);
  }
  assert.equal((await post("{", "wrong")).statusCode, 401);
  assert.equal((await post("{")).statusCode, 400);
  assert.equal((await post(Buffer.from([0xff, 0xfe]))).statusCode, 400);
  assert.equal((await post("{}")).statusCode, 400);
  assert.equal((await post(Buffer.alloc(3 * 1024 * 1024 + 1))).statusCode, 413);
  assert.equal(db.prepare("SELECT id FROM wa_events").get(), undefined);
  assert.equal((await post(raw)).statusCode, 200);
  assert.equal(db.prepare("SELECT wamid FROM wa_events").get()?.wamid, "wamid.one");
  const github = await app.inject({ method: "POST", url: "/webhooks/github", payload: {} });
  assert.equal(github.statusCode, process.env.GITHUB_WEBHOOK_SECRET ? 401 : 200);
});

test("commands older than the receipt horizon cannot relink or restart work after a sweep", async t => {
  const { db, enroll, deliver } = fixture(t);
  await enroll();
  await deliver(message("allow", "START", 4));
  const old = -31 * 86_400;
  const past = (time + old - 5) * 1000;
  db.prepare("UPDATE wa_bindings SET linked_ms=?").run(past);
  db.prepare("UPDATE wa_grants SET granted_ms=?").run(past);
  db.prepare("UPDATE wa_contacts SET consent_ms=?, last_user_ms=NULL").run(past);
  await deliver(message("obsolete", "NEW a stale request", old));
  assert.equal(db.prepare("SELECT 1 FROM jobs").get(), undefined);
  assert.equal(db.prepare("SELECT last_user_ms FROM wa_contacts").get()?.last_user_ms, null);
  await deliver(message("old-stop", "STOP", old));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
});

test("absent secrets disable the route and incomplete configuration fails closed", async t => {
  const app = Fastify();
  const db = openDb(":memory:");
  t.after(async () => { await app.close(); closeDb(); });
  registerWhatsAppWebhook(app, db, {});
  assert.throws(() => registerWhatsAppWebhook(app, db, { ...config, WHATSAPP_APP_SECRET: "" }), /distinct/);
  assert.equal((await app.inject(path)).statusCode, 404);
});

test("a wrong playground or repository stops startup instead of ignoring requests", async t => {
  const { db, enroll } = fixture(t);
  const start = (env: NodeJS.ProcessEnv) => registerWhatsAppWebhook(Fastify(), db, { ...config, ...env });
  assert.throws(() => start({ WHATSAPP_PLAYGROUND_ID: "typo" }), /WHATSAPP_PLAYGROUND_ID must match/);
  for (const env of [{ WHATSAPP_REPO_ID: "owner/repo" }, { WHATSAPP_REPO_ID: "" }, { WHATSAPP_PLAYGROUND_ID: "" }]) {
    assert.throws(() => start(env), /Set both/);
  }
  const warn = t.mock.method(log, "warn", () => {});
  start({ WHATSAPP_PLAYGROUND_ID: "", WHATSAPP_REPO_ID: "" }); // Recording opt-outs alone stays possible.
  assert.match(String(warn.mock.calls[0].arguments[0]), /requests are off/);
  assert.equal(grantsMismatch(db, { ...pilot, repoId: "5" }), false); // Nobody is enrolled yet.
  await enroll();
  assert.equal(grantsMismatch(db, pilot), false);
  const error = t.mock.method(log, "error", () => {});
  for (const repo of ["4", "5"]) {
    const app = Fastify();
    registerWhatsAppWebhook(app, db, { ...config, WHATSAPP_REPO_ID: repo });
    await app.ready();
    await app.close();
    assert.equal(error.mock.callCount(), repo === "4" ? 0 : 1);
  }
  assert.match(String(error.mock.calls[0].arguments[0]), /No WhatsApp requester has access/);
});

test("version 1 upgrades keep opt-outs and prevent old opt-ins from reversing them", async t => {
  const { db, deliver, enroll } = fixture(t);
  await enroll();
  db.exec(`
    DROP TABLE wa_publications;
    DROP INDEX wa_revision_event;
    ALTER TABLE wa_revisions DROP COLUMN event_id;
    DROP INDEX wa_closed_runs;
    DROP INDEX wa_proof_keys;
    DROP INDEX wa_action_sources;
    DROP INDEX wa_messages_age;
    ALTER TABLE wa_runs DROP COLUMN scrubbed_ms;
    DROP TABLE wa_consent_events;
    DROP INDEX wa_pending_stops;
    DROP TRIGGER wa_media_revoked;
    DROP TRIGGER wa_media_changed;
    DROP TRIGGER wa_media_stopped;
    DROP TABLE wa_media;
    DROP TABLE wa_outcomes;
    DROP TABLE wa_github_receipts;
    ALTER TABLE wa_runs DROP COLUMN check_after_ms;
    DROP TABLE wa_notifications;
    DROP INDEX wa_callback_id;
    ALTER TABLE wa_outbox DROP COLUMN created_ms;
    ALTER TABLE wa_outbox DROP COLUMN callback_id;
    ALTER TABLE wa_outbox DROP COLUMN mode;
    ALTER TABLE wa_outbox DROP COLUMN delivery;
    DROP TRIGGER wa_immutable_preview;
    DROP TRIGGER wa_expire_actions;
    DROP TRIGGER wa_discard_actions;
    DROP TABLE wa_selections;
    DROP INDEX wa_prompt_actions;
    DROP INDEX wa_run_actions;
    ALTER TABLE wa_actions DROP COLUMN source_id;
    ALTER TABLE wa_actions DROP COLUMN run_version;
    DROP TRIGGER wa_clear_payload;
    DROP TABLE wa_payloads;
    DELETE FROM wa_schema_versions WHERE version >= 2;
  `);
  db.prepare("UPDATE wa_contacts SET consent = 'stopped', consent_ms = ?").run((time + 5) * 1000);
  migrateWhatsApp(db);
  migrateWhatsApp(db);
  await deliver(message("old", "START", 3));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
  await deliver(message("fresh", "START", 6));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "allowed");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("group, mismatched, forwarded and future events cannot opt in or create jobs", async t => {
  const { db, deliver, post, enroll } = fixture(t);
  await enroll();
  await deliver(
    { ...message("group", "START", 2), group_id: "example" },
    { ...message("forward", "START", 3), context: { forwarded: true } },
    message("future", "START", 5000),
    message("unrelated", "OPT IN", 4, "US.123"),
  );
  const mismatch = payload();
  mismatch.entry[0].changes = [change([message("conflict", "START", 5)], { contacts: [{ user_id: "US.123" }] })];
  assert.equal((await post(JSON.stringify(mismatch))).statusCode, 200);
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "unknown");
  assert.equal(db.prepare("SELECT id FROM jobs").get(), undefined);
  await deliver(message("valid", "START", 6), message("stopwatch", "Change the stop button", 7));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "allowed");
  await deliver({
    id: "wamid.button", timestamp: String(time + 8), from_user_id: sender,
    type: "interactive", interactive: { button_reply: { id: "opt_out" } },
  });
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
});

test("mixed batches isolate destinations, status facts, malformed items and duplicate receipts", async t => {
  const { db, post } = fixture(t);
  const status = { id: "wamid.outbound", timestamp: String(time + 30) };
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      { id: "wrong", changes: [change([message("wrong", "STOP")])] },
      { id: "2", changes: [
        change([message("wrong2", "STOP")], { metadata: { phone_number_id: "wrong" } }),
        change([null, { id: 1 }, message("valid", "STOP")]),
      ] },
      { id: "2", changes: [
        change([message("valid", "STOP")], { statuses: [
          { ...status, status: "read" }, { ...status, status: "delivered" }, { ...status, status: "read" },
        ] }),
      ] },
    ],
  });
  for (let i = 0; i < 2; i++) assert.equal((await post(body)).statusCode, 200);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_events").get()?.n, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_consent_events").get()?.n, 1);
  assert.equal(db.prepare("SELECT recipient_enc FROM wa_contacts").get()?.recipient_enc, null);
  assert.equal(db.prepare("SELECT id FROM jobs").get(), undefined);
});

test("link and grant require separate consent, STOP suppresses old and new sends across re-opt-in", async t => {
  const { db, deliver, enroll } = fixture(t);
  const { grantId, binding } = await enroll();
  const send = (key: string) => queueMessage(db, { grantId, effectKey: "select/" + key, dueMs: 0, payloadRef: "private" });
  const before = send("before");
  await deliver(message("request1", "NEW make it blue", 2));
  assert.equal(db.prepare("SELECT id FROM jobs").get(), undefined);
  await deliver(message("start", "OPT IN", 3));
  assert.equal(claimMessage(db, before, () => true), undefined);
  const request = message("request2", "NEW make it green", 4);
  await deliver(request, request);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  const pending = send("pending");
  const inFlight = send("sending");
  assert.ok(claimMessage(db, inFlight, () => true));
  await deliver(message("stop", "  StoP! ", 6), message("old", "start", 5), message("tie", "START", 6));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE id = ?").get(pending)?.state, "suppressed");
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE id = ?").get(inFlight)?.state, "sending");
  const late = send("late");
  await deliver(message("request3", "NEW make it red", 7), message("rejoin", "START", 8));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.equal(db.prepare("SELECT last_user_ms FROM wa_contacts").get()?.last_user_ms, (time + 8) * 1000);
  assert.equal(claimMessage(db, pending, () => true), undefined);
  assert.equal(claimMessage(db, late, () => true), undefined);
  assert.ok(claimMessage(db, send("now"), () => true));
  assert.equal(operatorStop(db, "ep", binding, "admin"), "stopped");
  assert.equal(db.prepare("SELECT count(*) n FROM wa_consent_events").get()?.n, 4);
});

test("repeating START keeps the current consent period and STOP wins timestamp ties", async t => {
  const { db, deliver, enroll } = fixture(t);
  await enroll();
  await deliver(message("first", "START", 2), message("again", "OPT IN", 6),
    message("delayed", "NEW blue header", 4));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.equal(db.prepare("SELECT consent_ms FROM wa_contacts").get()?.consent_ms, (time + 6) * 1000);
  await deliver(message("old-stop", "STOP", 1));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "allowed");
  await deliver(message("tie-stop", "STOP", 6), message("tie-start", "START", 6));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
  await deliver(message("resume", "START", 9), message("repeat", "START", 12),
    message("pre-stop", "NEW green header", 5), message("post-stop", "NEW dark header", 10));
  assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.pre-stop'").get()?.decision, "denied");
  assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.post-stop'").get()?.decision, "queued");
});

test("a duplicate status can link an unknown send once without losing stronger evidence", async t => {
  const { db, deliver, enroll, post } = fixture(t);
  const { grantId } = await enroll();
  await deliver(message("start", "START", 2));
  const id = queueMessage(db, { grantId, effectKey: "select/1", dueMs: 0, payloadRef: "private" });
  const claim = claimMessage(db, id, () => true)!;
  assert.ok(recordSendResult(db, id, claim.attempts, { state: "unknown" }));
  const row = () => db.prepare("SELECT * FROM wa_outbox WHERE id = ?").get(id)!;
  const status = async (value: string, callback?: string) => {
    const batch = payload();
    batch.entry[0].changes = [change([], { statuses: [{
      id: "wamid.ack", timestamp: String(time + 5), status: value, biz_opaque_callback_data: callback,
    }] })];
    assert.equal((await post(JSON.stringify(batch))).statusCode, 200);
  };
  await status("delivered");
  await status("read");
  await status("delivered", "00000000-0000-4000-8000-000000000001");
  assert.equal(row().state, "unknown");
  await status("delivered", claim.callbackId);
  assert.equal(row().state, "accepted");
  assert.equal(row().delivery, "read");
  assert.equal(row().payload_ref, null);
  const settled = row();
  await status("delivered", claim.callbackId);
  assert.deepEqual(row(), settled);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_events WHERE wamid = 'wamid.ack'").get()?.n, 2);
  assert.equal(db.prepare("SELECT last_user_ms FROM wa_contacts").get()?.last_user_ms, (time + 2) * 1000);
});

test("a late STOP separates opt-ins without overriding a newer START or cancelling later work twice", async t => {
  const { db, deliver, enroll } = fixture(t);
  const { grantId } = await enroll();
  const pending = (key: string) => queueMessage(db, {
    grantId, effectKey: "select/" + key, dueMs: 0, payloadRef: "private",
  });
  const decision = (id: string) => db.prepare("SELECT decision FROM wa_events WHERE wamid = ?")
    .get("wamid." + id)?.decision;
  await deliver(message("initial", "START", 2));
  const old = pending("old");
  const stop = message("late-stop", "STOP", 4);
  await deliver(message("resume", "START", 6), message("repeat", "START", 9), stop,
    message("before", "NEW old", 3), message("during", "NEW red", 5), message("after", "NEW blue", 7));
  assert.equal(decision("before"), "denied");
  assert.equal(decision("during"), "denied");
  assert.equal(decision("after"), "queued");
  assert.equal(db.prepare("SELECT consent_ms FROM wa_contacts").get()?.consent_ms, (time + 9) * 1000);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE id = ?").get(old)?.state, "suppressed");
  const fresh = pending("fresh");
  await deliver(stop, message("older", "STOP", 3), message("same-time", "STOP", 4));
  assert.ok(claimMessage(db, fresh, () => true));
  assert.equal(db.prepare("SELECT count(*) n FROM wa_consent_events WHERE decision = 'stopped'").get()?.n, 1);
});

test("a signed identity change suspends the original binding until it is unlinked and reviewed", async t => {
  const { db, deliver, enroll } = fixture(t);
  const { grantId, binding } = await enroll();
  await deliver(message("start", "START", 2));
  const pending = queueMessage(db, { grantId, effectKey: "select/1", dueMs: 0, payloadRef: "private" });
  const notice = { ...message("changed", "", 3), type: "system",
    system: { type: "customer_changed_number", body: "private provider detail" } };
  await deliver(notice, notice, message("held", "NEW blue", 4));
  const event = db.prepare("SELECT id, decision FROM wa_events WHERE wamid = 'wamid.changed'").get()!;
  assert.equal(event.decision, "identity_review");
  assert.equal(db.prepare("SELECT count(*) n FROM wa_identity_reviews").get()?.n, 1);
  assert.equal(db.prepare("SELECT binding_id FROM wa_identity_reviews").get()?.binding_id, binding);
  assert.equal(db.prepare("SELECT id FROM jobs").get(), undefined);
  assert.equal(claimMessage(db, pending, () => true), undefined);
  assert.throws(() => finishReview(db, "ep", String(event.id), "operator"), /unlink/i);
  assert.throws(() => finishReview(db, "wrong", String(event.id), "operator"));
  // An identified change must not pause unrelated requesters on the same endpoint.
  t.mock.timers.enable({ apis: ["Date"], now: (time + 6) * 1000 });
  const second = issueInvitation(db, "ep", "directory/second", "operator");
  await deliver(message("second-link", "LINK " + second.token, 6, "US.456"));
  t.mock.timers.reset();
  const other = db.prepare("SELECT id FROM wa_bindings WHERE member_id = ?").get(second.memberId);
  grantRequester(db, scope, String(other?.id), "operator", (time + 7) * 1000);
  await deliver(message("second-start", "START", 8, "US.456"), message("other", "NEW red", 9, "US.456"));
  assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid = 'wamid.other'").get()?.decision, "queued");
  await deliver(message("stop", "STOP", 5));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts c JOIN wa_bindings b ON b.contact_id = c.id WHERE b.id = ?")
    .get(binding)?.consent, "stopped");
  assert.ok(unlinkSender(db, "ep", binding, "operator"));
  finishReview(db, "ep", String(event.id), "operator");
  await deliver(notice);
  assert.equal(db.prepare("SELECT event_id FROM wa_identity_reviews").get(), undefined);
  assert.equal(claimMessage(db, pending, () => true), undefined);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM wa_audit").all()), /private provider detail/);
});

test("only recognized system events hold an unresolved endpoint and they never extend the window", async t => {
  const { db, deliver, enroll } = fixture(t);
  await enroll();
  await deliver(message("start", "START", 2));
  const notice = { ...message("unknown", "", 3, ""), type: "system" };
  await deliver({ ...notice, system: { type: "other" } });
  assert.equal(db.prepare("SELECT id FROM wa_events WHERE decision = 'identity_review'").get(), undefined);
  await deliver({ ...notice, id: "wamid.identity", system: { type: "customer_identity_changed" } });
  assert.equal(db.prepare("SELECT last_user_ms FROM wa_contacts").get()?.last_user_ms, (time + 2) * 1000);
  await deliver(message("blocked", "NEW green", 4));
  assert.equal(db.prepare("SELECT id FROM jobs").get(), undefined);
  const id = db.prepare("SELECT id FROM wa_events WHERE decision = 'identity_review'").get()!.id;
  finishReview(db, "ep", String(id), "operator");
  await deliver(message("after", "NEW green", 5));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
});

test("unresolved opt-out holds dispatch, and a revoked sender can still opt out", async t => {
  const { db, deliver, enroll } = fixture(t);
  const { grantId } = await enroll();
  await deliver(message("ok", "START", 3));
  const id = queueMessage(db, { grantId, effectKey: "select/1", dueMs: 0, payloadRef: "private" });
  await deliver(message("phone", "STOP", 4, ""));
  assert.equal(claimMessage(db, id, () => true), undefined);
  const hold = db.prepare("SELECT id FROM wa_events WHERE decision = 'stop_review'").get();
  assert.ok(hold);
  finishReview(db, "ep", String(hold.id), "operator");
  assert.ok(claimMessage(db, id, () => true));
  revokeRequester(db, scope, grantId, "operator");
  await deliver(message("revoked", "Unsubscribe", 5));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
});

test("a failed item rolls back its receipt and consent and a redelivery resumes the batch", async t => {
  const { db, post } = fixture(t);
  const raw = JSON.stringify(payload(message("prior", "hello"), message("block", "STOP")));
  db.exec("CREATE TRIGGER fail_consent BEFORE INSERT ON wa_consent_events BEGIN SELECT RAISE(ABORT, 'private error'); END");
  const failure = await post(raw);
  assert.equal(failure.statusCode, 503);
  assert.doesNotMatch(failure.body, /private error/);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_events").get()?.n, 1);
  assert.equal(db.prepare("SELECT id FROM wa_contacts").get(), undefined);
  db.exec("DROP TRIGGER fail_consent");
  assert.equal((await post(raw)).statusCode, 200);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_events").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_consent_events").get()?.n, 1);
});
