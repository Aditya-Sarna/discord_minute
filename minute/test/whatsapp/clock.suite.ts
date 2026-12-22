import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { operatorStop } from "../../src/whatsapp/consent.js";
import { clockSkewMs } from "../../src/whatsapp/identity.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { fixture, message, time } from "./fixture.js";
import { pilot, setup } from "./preview-fixture.js";

// Offset of a message that Meta stamped this many seconds ahead of the host clock.
const ahead = (seconds: number) => Math.floor(Date.now() / 1000) - time + seconds;
const consent = (db: DatabaseSync) => db.prepare("SELECT consent FROM wa_contacts").get()?.consent;
const jobs = (db: DatabaseSync) => db.prepare("SELECT count(*) n FROM jobs").get()?.n;

for (const seconds of [3, clockSkewMs / 1000 - 30]) {
  test(`a host clock ${seconds} seconds slow still accepts, builds and answers a request`, async t => {
    const { db, deliver, dispatch, sent, makePreview } = await setup(t);
    await deliver(message("off", "STOP", ahead(seconds)), message("on", "START", ahead(seconds + 1)),
      message("ask", "NEW make the footer green", ahead(seconds + 2)));
    assert.equal(consent(db), "allowed");
    assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid = 'wamid.ask'").get()?.decision, "queued");
    assert.equal(jobs(db), 2);
    await workOnce(db, pilot, async () => makePreview(1)); // The request from before STOP is dropped.
    await workOnce(db, pilot, async () => makePreview(1));
    await dispatch();
    assert.equal(sent.length, 1);
    assert.match(sent[0].image!.caption, /Preview 1/);
  });
}

test("a request beyond the allowed clock difference has no effect", async t => {
  const { db, deliver, enroll } = fixture(t);
  await enroll();
  const late = clockSkewMs / 1000 + 60;
  await deliver(message("on", "START", ahead(late)));
  assert.equal(consent(db), "unknown");
  await deliver(message("yes", "START", 2), message("ask", "NEW blue header", ahead(late)));
  assert.equal(jobs(db), 0);
  assert.equal(db.prepare("SELECT last_user_ms FROM wa_contacts").get()?.last_user_ms, (time + 2) * 1000);
});

test("STOP always overrides an opt-in from a faster clock", async t => {
  const { db, deliver, enroll } = fixture(t);
  const { binding } = await enroll();
  const start = ahead(200);
  await deliver(message("on1", "START", start), message("off1", "STOP", start));
  assert.equal(consent(db), "stopped");
  await deliver(message("on2", "START", start + 1), message("off2", "STOP", ahead(5000)));
  assert.equal(consent(db), "stopped");
  await deliver(message("on3", "START", start + 2), { ...message("off3", "STOP"), timestamp: "invalid" });
  assert.equal(consent(db), "stopped");
  await deliver(message("on4", "START", start + 3));
  assert.equal(consent(db), "allowed");
  assert.equal(operatorStop(db, "ep", binding, "operator"), "stopped");
  assert.equal(consent(db), "stopped");
  await deliver(message("ask", "NEW blue header", start + 4));
  assert.equal(jobs(db), 0);
});
