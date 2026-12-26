import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { finishReview } from "../../src/whatsapp/consent.js";
import { dispatchOne } from "../../src/whatsapp/transport.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { message } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

// Neither notice comes from the enrolled requester. Both pause the endpoint until an operator reviews it.
const notices = {
  identity: { ...message("notice", "", 9, "US.stranger"), type: "system", system: { type: "user_changed_user_id" } },
  stop: message("notice", "STOP", 9, ""),
};
const review = (db: DatabaseSync) => finishReview(db, "ep",
  String(db.prepare("SELECT id FROM wa_events WHERE wamid = 'wamid.notice'").get()?.id), "operator");
const job = (db: DatabaseSync, type: string) => ({ ...db.prepare("SELECT status, attempts FROM jobs WHERE type = ?").get(type) });

for (const [kind, notice] of Object.entries(notices)) {
  test(`an unrelated ${kind} notice pauses queued and running previews without cancelling them`, async t => {
    const { db, deliver, dispatch, sent, makePreview } = await setup(t);
    let builds = 0;
    await workOnce(db, pilot, async ({ guard }) => {
      builds++;
      await deliver(notice);
      guard();
      return makePreview(1);
    });
    assert.deepEqual(job(db, "start"), { status: "queued", attempts: 0 });
    await workOnce(db, pilot, async () => { builds++; return makePreview(1); });
    await dispatch();
    assert.equal(builds, 1);
    assert.equal(sent.length, 0);
    review(db);
    await workOnce(db, pilot, async () => makePreview(1));
    assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "proof");
    await dispatch();
    assert.match(sent[0].image!.caption, /Preview 1/);
  });

  test(`a ${kind} hold during upload returns the unsent preview to the queue`, async t => {
    const { db, deliver, dispatch, sent, makePreview, graph } = await setup(t);
    await workOnce(db, pilot, async () => makePreview(1));
    await dispatchOne(db, pilot, { ...graph, upload: async () => { await deliver(notice); return "123"; } });
    assert.deepEqual({ ...db.prepare("SELECT state, attempts, callback_id FROM wa_outbox WHERE revision = 1").get() },
      { state: "pending", attempts: 0, callback_id: null });
    await dispatch();
    assert.equal(sent.length, 0);
    review(db);
    await dispatch();
    await dispatch();
    assert.equal(sent.length, 1);
  });

}

test("a hold on one requester leaves the job for review, and an opt-out still cancels it", async t => {
  const { db, deliver, makePreview } = await setup(t);
  await deliver({ ...notices.identity, from_user_id: message("x", "").from_user_id });
  let builds = 0;
  const build = async () => { builds++; return makePreview(1); };
  await workOnce(db, pilot, build);
  assert.deepEqual(job(db, "start"), { status: "queued", attempts: 0 });
  await deliver(message("off", "STOP", 10));
  db.exec("DELETE FROM wa_identity_reviews");
  await workOnce(db, pilot, build);
  assert.equal(builds, 0);
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "exited");
});
