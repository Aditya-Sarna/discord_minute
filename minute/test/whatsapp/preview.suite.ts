import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { installDeps } from "../../src/preview.js";
import { whatsappAdapter } from "../../src/whatsapp/adapter.js";
import { revokeRequester } from "../../src/whatsapp/identity.js";
import { registerWhatsAppWebhook } from "../../src/whatsapp/webhook.js";
import { cloudApi, dispatchOne } from "../../src/whatsapp/transport.js";
import { recoverPreviewJobs, workOnce } from "../../src/whatsapp/worker.js";
import { config, message, scope, sender, time } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

test("preview installation runs the platform npm launcher with the supplied environment", async t => {
  const { root } = await setup(t);
  const windows = process.platform === "win32";
  writeFileSync(join(root, "package.json"), '{"private":true}');
  writeFileSync(join(root, windows ? "npm.cmd" : "npm"), windows
    ? "@echo %INSTALL_MARKER% %* > installed.txt\r\n"
    : '#!/bin/sh\necho "$INSTALL_MARKER $*" > installed.txt\n', { mode: 0o755 });
  const playground = { ...pilot.playground, preview: { ...pilot.playground.preview, install: true, cwd: "" } };
  await installDeps(root, playground, undefined, {
    PATH: root, PATHEXT: ".CMD", SystemRoot: process.env.SystemRoot, INSTALL_MARKER: "local",
  });
  assert.equal(readFileSync(join(root, "installed.txt"), "utf8").trim(),
    "local install --no-audit --no-fund --legacy-peer-deps");
});

test("repeating START preserves a queued build, but opting out and back in cancels it", async t => {
  const { db, deliver, makePreview, dispatch, sent } = await setup(t);
  let builds = 0;
  const build = async () => makePreview(++builds);
  await deliver(message("again", "START", 4));
  await workOnce(db, pilot, build);
  await dispatch();
  assert.equal(builds, 1);
  assert.equal(sent.length, 1);
  await deliver(message("other", "NEW blue", 5), message("stop", "STOP", 6), message("resume", "START", 7));
  await workOnce(db, pilot, build);
  await dispatch();
  assert.equal(builds, 1);
  assert.equal(sent.length, 1);
  assert.equal(db.prepare("SELECT error FROM jobs WHERE status='failed'").get()?.error, "inactive");
});

test("a delayed STOP blocks a queued build even when the newer START arrived first", async t => {
  const { db, deliver, dispatch, sent, makePreview } = await setup(t);
  await deliver(message("resume", "START", 6), message("late-stop", "STOP", 5));
  let builds = 0;
  await workOnce(db, pilot, async () => makePreview(++builds));
  await dispatch();
  assert.equal(builds, 0);
  assert.equal(sent.length, 0);
  await deliver(message("fresh", "NEW green", 7));
  await workOnce(db, pilot, async () => makePreview(++builds));
  await dispatch();
  assert.equal(builds, 1);
  assert.equal(sent.length, 1);
});

test("unknown and stale quotes get the same private notice without creating an edit", async t => {
  const { db, deliver, dispatch, sent, makePreview } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatch();
  const unknown = reply("missing", "private request", 99);
  await deliver(unknown, unknown, reply("another", "private request", 98));
  await dispatch();
  assert.match(sent[1].text!.body, /unavailable/i);
  assert.doesNotMatch(sent[1].text!.body, /private|wamid|#10|Blue header|https?:/);
  assert.equal(db.prepare("SELECT id FROM jobs WHERE type='iterate'").get(), undefined);
  await deliver(reply("change", "darker"));
  await workOnce(db, pilot, async () => makePreview(2));
  await dispatch();
  assert.match(sent[2].image!.caption, /Preview 2/);
  await deliver(reply("stale", "lighter"));
  await dispatch();
  assert.deepEqual(sent[3].text, sent[1].text);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='iterate'").get()?.n, 1);
  await deliver(message("stop", "STOP", 10), { ...reply("stopped", "old", 95), timestamp: String(time + 11) });
  assert.equal(db.prepare("SELECT id FROM wa_outbox WHERE state='pending'").get(), undefined);
});

test("signed NEW, desktop, mobile, revision, stale quote and undo keep proofs separate", async t => {
  const { db, deliver, makePreview, sent, uploads, dispatch } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  assert.equal(db.prepare("SELECT count(*) n FROM wa_payloads").get()?.n, 1);
  await dispatch();
  assert.equal(sent[0].recipient, sender);
  assert.equal(sent[0].to, undefined);
  assert.equal(sent[0].image?.id, "123");
  assert.match(sent[0].image!.caption, /Preview 1 · desktop/);
  assert.equal(uploads[0].get("messaging_product"), "whatsapp");
  assert.equal(db.prepare("SELECT count(*) n FROM wa_payloads").get()?.n, 0);
  await deliver(reply("mobile", "MOBILE"), reply("mobile", "MOBILE"));
  await dispatch();
  assert.match(sent[1].image!.caption, /mobile/);
  assert.match(await (uploads[1].get("file") as Blob).text(), /after-phone.png1/);
  await deliver({ ...reply("intruder", "red"), from_user_id: "US.999" }, reply("approval", "looks good"),
    reply("edit", "darker", 2), reply("racing", "lighter"), reply("edit", "darker", 2));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
  assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.racing'").get()?.decision, "busy");
  let observed;
  await workOnce(db, pilot, async input => {
    observed = [input.text, input.previousSha];
    return makePreview(2);
  });
  assert.deepEqual(observed, ["darker", "1".repeat(40)]);
  await dispatch();
  assert.match(sent[2].text!.body, /Still working on that request/);
  await dispatch();
  assert.match(sent[3].image!.caption, /Preview 2/);
  await deliver(reply("old", "red"), reply("undo", "undo", 4));
  assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.old'").get()?.decision, "stale_preview");
  await workOnce(db, pilot, async input => {
    observed = [input.text, input.previousSha];
    return makePreview(3);
  });
  assert.deepEqual(observed, ["undo", "2".repeat(40)]);
  assert.equal(db.prepare("SELECT count(DISTINCT proof_key) n FROM wa_revisions").get()?.n, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_approvals").get()?.n, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("Fastify starts delivery with credentials and drains the worker before close", async t => {
  const { db, makePreview } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  const server = Fastify();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    return Response.json(url.endsWith("/media") ? { id: "12" } : { messages: [{ id: "wamid.delivered" }] });
  });
  registerWhatsAppWebhook(server, db, {
    ...config, WHATSAPP_ACCESS_TOKEN: "test", WHATSAPP_GRAPH_API_VERSION: "v25.0",
  });
  try {
    await server.ready();
    const deadline = Date.now() + 5000;
    while (calls.length < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    await server.close();
  }
  assert.deepEqual(calls, ["https://graph.facebook.com/v25.0/3/media", "https://graph.facebook.com/v25.0/3/messages"]);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE wamid='wamid.delivered'").get()?.state, "accepted");
});

test("an unreadable interrupted run is held without blocking recovery for another request", async t => {
  const { db, deliver, runId } = await setup(t);
  await deliver(message("other", "NEW another edit", 5));
  db.prepare("UPDATE runs SET data = '{' WHERE id = ?").run(runId);
  db.exec("UPDATE jobs SET status = 'running', attempts = 3");
  recoverPreviewJobs(db, pilot.keys.encryption);
  assert.equal(db.prepare("SELECT error FROM jobs WHERE run_id = ?").get(runId)?.error, "invalid_run");
  assert.equal(db.prepare("SELECT error FROM jobs WHERE run_id <> ?").get(runId)?.error, "interrupted");
  assert.equal(db.prepare("SELECT 1 FROM jobs WHERE status = 'running'").get(), undefined);
  assert.equal(db.prepare("SELECT result FROM wa_audit WHERE reason_code = 'invalid_run'").get()?.result, "held");
});

test("failed edits preserve the last reviewable revision and permit retry", async t => {
  const { db, deliver, makePreview, sent, dispatch } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatch();
  await deliver(reply("edit", "smaller"));
  await workOnce(db, pilot, async () => { throw new Error("secret workspace or provider data"); });
  await dispatch();
  assert.match(sent[1].text!.body, /Reply to preview 1/);
  assert.doesNotMatch(JSON.stringify(sent), /secret/);
  assert.equal(db.prepare("SELECT revision FROM wa_runs").get()?.revision, 1);
  await deliver(reply("retry", "smaller"));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()?.n, 1);
  db.exec("UPDATE jobs SET status='running', attempts=3 WHERE status='queued'");
  recoverPreviewJobs(db, pilot.keys.encryption);
  assert.equal(db.prepare("SELECT active_job_id FROM wa_runs").get()?.active_job_id, null);
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "proof");
});

test("changed preview bytes are never uploaded, recovery text accepts a deliberate resend", async t => {
  const { deliver, makePreview, uploads, dispatch, root, sent, db } = await setup(t);
  const preview = makePreview(1);
  await workOnce(db, pilot, async () => preview);
  const path = join(root, "proof", preview.key.split("/")[0], "after.png");
  writeFileSync(path, "replacement");
  await dispatch();
  await dispatch();
  assert.equal(uploads.length, 0);
  assert.match(sent[0].text!.body, /RESEND/);
  const before = sent.length;
  await deliver(reply("blocked", "change it"), reply("again", "RESEND"));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  writeFileSync(path, Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("after.png1")]));
  await dispatch();
  assert.match(sent[before].text!.body, /Send REQUESTS to see your previews/);
  await dispatch();
  assert.equal(sent[before + 1].image?.id, "123");
});

test("STOP between upload and message dispatch blocks the send", async t => {
  const { db, deliver, makePreview, sent, graph } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatchOne(db, pilot, { ...graph, upload: async () => {
    await deliver(message("stop", "STOP", 9));
    return "123";
  } });
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE revision=1").get()?.state, "suppressed");
  assert.equal(db.prepare("SELECT count(*) n FROM wa_payloads").get()?.n, 0);
});

test("a new opt-in cannot revive an in-flight send or a queued job from before STOP", async t => {
  const { db, deliver, makePreview, sent, graph } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await deliver(message("second", "NEW make it green", 5));
  await dispatchOne(db, pilot, { ...graph, upload: async () => {
    await deliver(message("stop", "STOP", 9), message("restart", "START", 10));
    return "123";
  } });
  let built = false;
  await workOnce(db, pilot, async () => { built = true; return makePreview(2); });
  assert.equal(built, false);
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_runs WHERE active_job_id IS NOT NULL").get()?.n, 0);
});

test("revocation while building prevents publication and clears pending status", async t => {
  const { db, grantId, makePreview } = await setup(t);
  await workOnce(db, pilot, async () => {
    revokeRequester(db, scope, grantId, "test");
    return makePreview(1);
  });
  assert.equal(db.prepare("SELECT active_job_id FROM wa_runs").get()?.active_job_id, null);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_revisions").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_payloads").get()?.n, 0);
});

test("adapter deduplicates effects, limits text, checks the window and quarantines ambiguous sends", async t => {
  const { db, grantId, runId, sent, dispatch, graph } = await setup(t);
  const chat = whatsappAdapter(db, pilot.keys.encryption, { grantId, runId, effectKey: "one" });
  await chat.postAnswer("a".repeat(4400));
  await chat.postAnswer("different");
  await dispatch();
  await dispatch();
  assert.deepEqual(sent.map(item => item.text?.body.length), [3800, 600]);
  await chat.askWithChips("Choose", [{ label: "A", customId: "private" }]);
  await dispatchOne(db, pilot, cloudApi("3", "v25.0", "test", async () => { throw new Error("timeout"); }));
  await dispatch();
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE effect_key='question/one'").get()?.state, "unknown");
  await chat.postExit("closed");
  db.prepare("UPDATE wa_contacts SET last_user_ms = ?").run(Date.now() - 86_400_000);
  await dispatchOne(db, pilot, graph);
  assert.equal(sent.length, 2);
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE effect_key='exit/one'").get()?.state, "suppressed");
});
