import assert from "node:assert/strict";
import { test } from "node:test";
import { queueContent } from "../../src/whatsapp/adapter.js";
import { day, inWindow, templatesFrom } from "../../src/whatsapp/delivery.js";
import { cloudApi, dispatchOne } from "../../src/whatsapp/transport.js";
import { clockSkewMs } from "../../src/whatsapp/identity.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { pilotStatus } from "../../src/whatsapp/status.js";
import { change, message, time } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

const templates = templatesFrom({
  WHATSAPP_TEMPLATE_LANGUAGE: "en_US", WHATSAPP_TEMPLATE_PREVIEW: "preview_notice",
  WHATSAPP_TEMPLATE_HANDOFF: "engineering_notice",
});

test("customer window is half-open and rejects future and missing timestamps", () => {
  const now = Date.now();
  assert.equal(inWindow(null, now), false);
  assert.equal(inWindow(now + clockSkewMs, now), true);
  assert.equal(inWindow(now + clockSkewMs + 1, now), false);
  assert.equal(inWindow(now - day, now), false);
  assert.equal(inWindow(now - day + 1, now), true);
});

test("outbox writes nest and roll back atomically without the Node transaction getter", async t => {
  const { db, runId, grantId } = await setup(t);
  const legacy = { exec: db.exec.bind(db), prepare: db.prepare.bind(db) } as typeof db;
  const target = { runId, grantId, effectKey: "text/atomic" };
  db.exec("BEGIN IMMEDIATE");
  assert.throws(() => queueContent(legacy, Buffer.alloc(1), target, { text: "private" }));
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE effect_key=?").get(target.effectKey), undefined);
  const id = queueContent(legacy, pilot.keys.encryption, target, { text: "private" });
  assert.ok(db.prepare("SELECT 1 FROM wa_payloads WHERE outbox_id=?").get(id));
  db.exec("ROLLBACK");
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE id=?").get(id), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_payloads WHERE outbox_id=?").get(id), undefined);
});

test("explicit throttling honors retry-after, retains the same intent and stops after three attempts", async t => {
  const { db, runId, grantId } = await setup(t);
  const id = queueContent(db, pilot.keys.encryption, { runId, grantId, effectKey: "text/test" }, { text: "hello" });
  const calls = new Set<string>();
  const graph = cloudApi("3", "v25.0", "test", async (_, init) => {
    calls.add(JSON.parse(String(init?.body)).biz_opaque_callback_data);
    return new Response(null, { status: 429, headers: { "Retry-After": "40" } });
  });
  const now = Date.now();
  await dispatchOne(db, pilot, graph);
  await dispatchOne(db, pilot, graph);
  assert.equal(calls.size, 1);
  const row = db.prepare("SELECT state, due_ms FROM wa_outbox WHERE id=?").get(id);
  assert.equal(row?.state, "pending");
  assert.ok(Number(row?.due_ms) >= now + 40_000);
  for (let i = 0; i < 3; i++) {
    db.exec("UPDATE wa_outbox SET due_ms=0");
    await dispatchOne(db, pilot, graph);
  }
  assert.equal(calls.size, 3);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE id=?").get(id)?.state, "failed");
  assert.equal(db.prepare("SELECT count(*) n FROM wa_payloads").get()?.n, 0);
});

test("signed status resolves an ambiguous send once and late events cannot regress read state", async t => {
  const { db, post, grantId, runId } = await setup(t);
  const id = queueContent(db, pilot.keys.encryption, { runId, grantId, effectKey: "text/unknown" }, { text: "hello" });
  let callback: string | undefined;
  const graph = cloudApi("3", "v25.0", "test", async (_, init) => {
    callback = JSON.parse(String(init?.body)).biz_opaque_callback_data;
    throw new Error("timeout");
  });
  await dispatchOne(db, pilot, graph);
  assert.ok(callback);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE id=?").get(id)?.state, "unknown");
  const statuses = ["read", "delivered", "sent", "read"].map(status => ({
    id: "wamid.remote", timestamp: String(time + 25), status, biz_opaque_callback_data: callback,
  }));
  const result = await post(JSON.stringify({
    object: "whatsapp_business_account", entry: [{ id: "2", changes: [change([], { statuses })] }],
  }));
  assert.equal(result.statusCode, 200);
  const row = db.prepare("SELECT state,delivery,wamid,payload_ref FROM wa_outbox WHERE id=?").get(id);
  assert.deepEqual({ ...row }, { state: "accepted", delivery: "read", wamid: "wamid.remote", payload_ref: null });
  assert.equal(db.prepare("SELECT last_user_ms FROM wa_contacts").get()?.last_user_ms, (time + 3) * 1000);
});

for (const first of ["failed", "read"]) {
  test(`a quote uses reconciled delivery when ${first} arrives first`, async t => {
    const { db, deliver, dispatch, makePreview, receipt } = await setup(t);
    await workOnce(db, pilot, async () => makePreview(1));
    await dispatch();
    await receipt(1, first);
    if (first === "failed") {
      await deliver(reply("unseen", "darker"));
      assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.unseen'").get()?.decision, "unknown_quote");
    }
    await receipt(1, first === "failed" ? "read" : "failed");
    await deliver(reply("seen", "darker"));
    assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.seen'").get()?.decision, "queued");
  });
}

test("a callback resolving a timeout uses stronger receipts that already arrived", async t => {
  const { db, runId, grantId, graph, receipt } = await setup(t);
  const id = queueContent(db, pilot.keys.encryption, { runId, grantId, effectKey: "text/late" }, { text: "hello" });
  await dispatchOne(db, pilot, { ...graph, send: async () => ({ state: "unknown" }) });
  const callback = db.prepare("SELECT callback_id FROM wa_outbox WHERE id=?").get(id)?.callback_id;
  assert.ok(typeof callback === "string");
  await receipt(1, "read");
  await receipt(1, "failed", callback);
  assert.equal(db.prepare("SELECT delivery FROM wa_outbox WHERE id=?").get(id)?.delivery, "read");
});

test("delivery evidence arriving before HTTP success is reconciled by scoped message ID", async t => {
  const { db, post, runId, grantId, graph } = await setup(t);
  const id = queueContent(db, pilot.keys.encryption, { runId, grantId, effectKey: "text/early" }, { text: "hello" });
  await dispatchOne(db, pilot, { ...graph, send: async () => {
    const statuses = ["delivered", "read", "sent"].map(status => ({
      id: "wamid.fast", timestamp: String(time + 25), status,
    }));
    const result = await post(JSON.stringify({
      object: "whatsapp_business_account", entry: [{ id: "2", changes: [change([], { statuses })] }],
    }));
    assert.equal(result.statusCode, 200);
    return { state: "accepted", wamid: "wamid.fast" };
  } });
  assert.equal(db.prepare("SELECT delivery FROM wa_outbox WHERE id=?").get(id)?.delivery, "read");
});

test("inconsistent stored ownership or an intent expiring during upload prevents delivery", async t => {
  const { db, graph, dispatch, sent, uploads, makePreview, deliver } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatchOne(db, pilot, { ...graph, upload: async () => {
    db.prepare("UPDATE wa_outbox SET created_ms=? WHERE state='sending'").run(Date.now() - day);
    return "123";
  } });
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE revision=1").get()?.state, "suppressed");
  await deliver(message("another", "NEW green", 6));
  await workOnce(db, pilot, async () => ({ ...makePreview(2), number: 11 }));
  db.exec(`UPDATE runs SET data = json_set(data, '$.requesterId', 'wrong') WHERE pr_number = 11`);
  await dispatch();
  assert.equal(uploads.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE state='sending'").get(), undefined);
});

test("expired preview sends only a verified static template, which cannot approve or edit", async t => {
  const { db, deliver, makePreview, dispatch, sent } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  db.prepare("UPDATE wa_contacts SET last_user_ms=?").run(Date.now() - day);
  const calls: string[] = [];
  const graph = cloudApi("3", "v25.0", "test", async (url, init) => {
    calls.push(String(url));
    if (calls.length === 1) return Response.json({ data: [{
      name: "preview_notice", language: "en_US", status: "APPROVED", category: "UTILITY",
      components: [{ type: "BODY", text: "Your preview is ready. Reply RESEND to see it." }],
    }] });
    const body = JSON.parse(String(init?.body));
    assert.equal(body.type, "template");
    assert.deepEqual(body.template, templates.preview);
    assert.equal(body.image, undefined);
    assert.equal(body.text, undefined);
    return Response.json({ messages: [{ id: "wamid.out9" }] });
  });
  await dispatchOne(db, { ...pilot, templates }, graph);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /\/2\/message_templates\?name=preview_notice/);
  assert.equal(db.prepare("SELECT mode FROM wa_outbox WHERE state='accepted'").get()?.mode, "template");
  const report = pilotStatus(db, "ep").messagesCreatedLast24h;
  assert.equal(report.acceptedTemplates, 1);
  assert.equal(report.confirmedTemplates, 0);
  db.exec("UPDATE wa_outbox SET delivery='delivered' WHERE mode='template'");
  assert.equal(pilotStatus(db, "ep").messagesCreatedLast24h.confirmedTemplates, 1);
  await deliver(reply("approval", "approve", 9), reply("edit", "darker", 9), reply("again", "RESEND", 9));
  assert.equal(db.prepare("SELECT count(*) n FROM wa_actions").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  await dispatch();
  assert.match(sent[0].text!.body, /Send REQUESTS to see your previews/);
  await dispatch();
  assert.equal(sent[1].image?.id, "123");
});

test("unapproved templates, arbitrary effects and expired controls never leave the service", async t => {
  const { db, grantId, runId, makePreview } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  db.prepare("UPDATE wa_contacts SET last_user_ms=?").run(Date.now() - day);
  queueContent(db, pilot.keys.encryption, { runId, grantId, effectKey: "answer/test" }, { text: "private" });
  const requests: string[] = [];
  const graph = cloudApi("3", "v25.0", "test", async url => {
    requests.push(String(url));
    return Response.json({ data: [{
      name: "preview_notice", language: "en_US", status: "PAUSED", category: "UTILITY", components: [],
    }] });
  });
  await dispatchOne(db, { ...pilot, templates }, graph);
  await dispatchOne(db, { ...pilot, templates }, graph);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /message_templates/);
  assert.equal(db.prepare("SELECT 1 FROM wa_notifications").get(), undefined);
});

test("unknown templates count toward the per-run and per-contact rolling limits", async t => {
  const { db, deliver, makePreview, runId, grantId } = await setup(t);
  await deliver(message("next", "NEW light", 4), message("third", "NEW dark", 5));
  for (const n of [1, 2, 3]) await workOnce(db, pilot, async () => ({ ...makePreview(n), number: 10 + n }));
  db.prepare("UPDATE wa_contacts SET last_user_ms=?").run(Date.now() - day);
  queueContent(db, pilot.keys.encryption, { runId, grantId, effectKey: "handoff/1" }, { text: "notice" });
  let calls = 0;
  const graph = cloudApi("3", "v25.0", "test", async () => { throw new Error(); });
  graph.approved = async () => true;
  graph.send = async () => { calls++; return { state: "unknown" }; };
  for (let i = 0; i < 4; i++) await dispatchOne(db, { ...pilot, templates }, graph);
  assert.equal(calls, 2);
  assert.equal(db.prepare("SELECT count(DISTINCT run_id) n FROM wa_notifications").get()?.n, 2);
});

test("an upload can retry before delivery and STOP cancels the pending retry", async t => {
  const { db, deliver, makePreview, sent, dispatch } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatchOne(db, pilot, cloudApi("3", "v25.0", "test", async () => new Response(null, { status: 503 })));
  assert.equal(db.prepare("SELECT attempts FROM wa_outbox WHERE state='pending'").get()?.attempts, 1);
  await deliver(message("stop", "STOP", 6));
  db.exec("UPDATE wa_outbox SET due_ms=0");
  await dispatch();
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT 1 FROM wa_payloads").get(), undefined);
});
