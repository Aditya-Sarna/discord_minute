import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { processMedia } from "../../src/whatsapp/media.js";
import { mediaProcessor } from "../../src/whatsapp/media-files.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { config, fixture, message } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

const enabled = { WHATSAPP_MEDIA_ENABLED: "true" };
const env = {
  ...config, ...enabled, WHATSAPP_GRAPH_API_VERSION: "v25.0", WHATSAPP_ACCESS_TOKEN: "graph-secret",
  WHATSAPP_TRANSCRIPTION_MODEL: "local-voice", WHATSAPP_VISION_MODEL: "local-vision",
};
const voice = Buffer.from("OggS......OpusHead");
const item = (bytes: Buffer, mime_type = "audio/ogg; codecs=opus") =>
  ({ id: "123", mime_type, sha256: createHash("sha256").update(bytes).digest("base64") });
const audio = (id: string) => ({ ...message(id, "", 5), type: "audio", audio: item(voice) });
const tap = (id: string, token: string, n = 1) => ({
  ...reply(id, "", n), type: "interactive", interactive: { type: "button_reply", button_reply: { id: token } },
});

test("a voice note must be confirmed in context and the local transcriber never sees provider credentials", async t => {
  const { db, enroll, deliver } = fixture(t, enabled);
  await enroll();
  await deliver(message("start", "START", 2), audio("a"), audio("a"));
  const calls: string[] = [];
  const processor = mediaProcessor(env, async (url, init) => {
    calls.push(String(url));
    if (calls.length === 1) return Response.json({
      ...item(voice), file_size: voice.length, url: "https://lookaside.fbsbx.com/private",
    });
    if (calls.length === 2) return new Response(voice);
    assert.equal(init?.headers, undefined);
    assert.equal((init?.body as FormData).get("model"), "local-voice");
    return Response.json({ text: "Make the heading red" });
  });
  await processMedia(db, pilot, processor);
  assert.deepEqual(calls, ["https://graph.facebook.com/v25.0/123?phone_number_id=3",
    "https://lookaside.fbsbx.com/private", "http://127.0.0.1:8000/v1/audio/transcriptions"]);
  assert.equal(db.prepare("SELECT 1 FROM jobs").get(), undefined);
  const row = db.prepare("SELECT state, encrypted FROM wa_media").get();
  assert.equal(row?.state, "confirm");
  assert.ok(row?.encrypted instanceof Uint8Array && !Buffer.from(row.encrypted).includes("heading"));
  const { cloudApi, dispatchOne } = await import("../../src/whatsapp/transport.js");
  let token = "";
  await dispatchOne(db, pilot, cloudApi("3", "v25.0", "test", async (_, init) => {
    const { interactive } = JSON.parse(String(init?.body));
    assert.match(interactive.body.text, /Make the heading red/);
    token = interactive.action.buttons[0].reply.id;
    return Response.json({ messages: [{ id: "wamid.out1" }] });
  }));
  await deliver(tap("wrong", token, 22));
  assert.equal(db.prepare("SELECT 1 FROM jobs").get(), undefined);
  await deliver(tap("ok", token), tap("again", token));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='start'").get()?.n, 1);
  assert.equal(db.prepare("SELECT encrypted FROM wa_media").get()?.encrypted, null);
});

test("quoted image feedback stays on its original run and requires confirmation", async t => {
  const { db, deliver, makePreview, sent, dispatch, runId } = await setup(t, enabled);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatch();
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  const image = { ...item(bytes, "image/png"), caption: "Match this heading" };
  await deliver({ ...reply("photo", ""), type: "image", image });
  const extract = mediaProcessor(env, async (url, init) => {
    if (String(url).startsWith("https://graph.")) return Response.json({
      ...image, file_size: bytes.length, url: "https://lookaside.fbsbx.com/photo",
    });
    if (String(url).startsWith("https://lookaside.")) return new Response(bytes);
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    assert.match(String(init?.body), /data:image\/png;base64/);
    return Response.json({ choices: [{ message: { content: "Large dark blue text" } }] });
  });
  await processMedia(db, pilot, extract);
  await dispatch();
  const prompt = sent[1].interactive!;
  assert.match(prompt.body.text, /Match this heading\nLarge dark blue text/);
  await deliver(tap("apply", prompt.action.buttons[0].reply.id, 2));
  const job = db.prepare("SELECT run_id, payload FROM jobs WHERE type='iterate'").get();
  assert.equal(job?.run_id, runId);
  assert.equal(JSON.parse(String(job?.payload)).text, "Match this heading\nLarge dark blue text");
});

test("external media hosts, mismatched hashes, oversized downloads and remote processors fail closed", async () => {
  assert.throws(() => mediaProcessor({ ...env, WHATSAPP_MEDIA_BASE_URL: "https://untrusted.example" }));
  for (const change of [
    { url: "https://lookaside.fbsbx.com.other.example/file" }, { file_size: 20_000_000 }, { sha256: "0".repeat(64) },
  ]) {
    let requests = 0;
    const extract = mediaProcessor(env, async () => {
      requests++;
      return Response.json({ ...item(voice), url: "https://lookaside.fbsbx.com/file", file_size: voice.length, ...change });
    });
    await assert.rejects(extract(item(voice), () => {}));
    assert.equal(requests, 1);
  }
  const doc = Buffer.from("Change heading");
  const processor = mediaProcessor(env, async url => String(url).includes("graph.facebook")
    ? Response.json({ ...item(doc, "text/plain"), url: "https://lookaside.fbsbx.com/file", file_size: doc.length })
    : new Response(Buffer.from("Wrong contents")));
  await assert.rejects(processor(item(doc, "text/plain"), () => {}));
});

test("voice cannot approve a preview, a spoken STOP opts out, and pending media is cleared", async t => {
  const { db, deliver, enroll } = fixture(t, enabled);
  await enroll();
  await deliver(message("start", "START", 2), audio("one"), audio("two"), audio("three"));
  await processMedia(db, pilot, async () => "approve");
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_media WHERE state='confirm'").get(), undefined);
  await processMedia(db, pilot, async () => "STOP");
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
  assert.equal(db.prepare("SELECT 1 FROM wa_media WHERE encrypted IS NOT NULL").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE state='pending'").get(), undefined);
});

test("a late STOP expires an earlier media confirmation while keeping the newer opt-in", async t => {
  const { db, deliver, enroll } = fixture(t, enabled);
  await enroll();
  await deliver(message("start", "START", 2), audio("voice"));
  await processMedia(db, pilot, async () => "Make the heading blue");
  assert.equal(db.prepare("SELECT state FROM wa_media").get()?.state, "confirm");
  await deliver(message("resume", "START", 8), message("late", "STOP", 7));
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "allowed");
  const row = db.prepare("SELECT state, encrypted, digest FROM wa_media").get();
  assert.deepEqual({ ...row }, { state: "expired", encrypted: null, digest: null });
});

test("a redundant START preserves media processing and a real STOP expires the confirmation", async t => {
  const { db, deliver, enroll } = fixture(t, enabled);
  await enroll();
  await deliver(message("start", "START", 2), audio("voice"), message("repeat", "START", 6));
  await processMedia(db, pilot, async () => "Make the heading blue");
  assert.equal(db.prepare("SELECT state FROM wa_media").get()?.state, "confirm");
  await deliver(message("stop", "STOP", 7), message("resume", "START", 8));
  const media = db.prepare("SELECT state, encrypted, digest FROM wa_media").get();
  assert.deepEqual({ ...media }, { state: "expired", encrypted: null, digest: null });
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE state='pending'").get(), undefined);
});

test("disabled media never reserves a download", async t => {
  const { db, deliver, enroll } = fixture(t);
  await enroll();
  await deliver(message("start", "START", 2), audio("one"));
  assert.equal(db.prepare("SELECT 1 FROM wa_media").get(), undefined);
});
