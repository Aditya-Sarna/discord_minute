import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { recoverPreviewJobs, recheckPublication, workOnce } from "../../src/whatsapp/worker.js";
import { pilot, reply, setup } from "./preview-fixture.js";
import { message, scope } from "./fixture.js";

async function interrupted(t: TestContext) {
  const ctx = await setup(t);
  const { db, runId, makePreview } = ctx;
  const preview = makePreview(1);
  const writes: string[] = [];
  const reads: URL[] = [];
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "test-only";
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  });
  const { owner, repo, defaultBranch } = pilot.playground.github;
  const base = `/repos/${owner}/${repo}`;
  const draft = {
    number: 10, state: "open", draft: true, html_url: preview.url,
    base: { repo: { id: 4 }, ref: defaultBranch },
    head: { repo: { id: 4 }, ref: runId, sha: preview.sha },
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const target = new URL(url);
    if (init.method !== "GET") writes.push(target.pathname);
    reads.push(target);
    if (target.pathname === base) return Response.json({ id: 4 });
    if (target.pathname === base + "/pulls") return Response.json([draft]);
    if (target.pathname === base + "/pulls/10") return Response.json(draft);
    throw new Error("Unexpected GitHub request");
  });
  await workOnce(db, pilot, async ({ checkpoint }) => {
    checkpoint(preview);
    throw new Error("No response after publication");
  });
  const saved = db.prepare("SELECT encrypted, state FROM wa_publications").get();
  assert.equal(saved?.state, "checking");
  assert.ok(!Buffer.from(saved!.encrypted as Uint8Array).includes("Blue header"));
  assert.equal(db.prepare("SELECT count(*) AS n FROM wa_revisions").get()?.n, 0);
  db.exec("UPDATE jobs SET status='running' WHERE status='queued'");
  recoverPreviewJobs(db, pilot.keys.encryption);
  let builds = 0;
  async function verify() {
    await workOnce(db, pilot, async () => { builds++; return preview; });
    assert.equal(builds, 0);
    assert.deepEqual(writes, []);
  }
  return { ...ctx, verify, reads, draft, preview };
}

test("interrupted publication reads back the exact draft and proofs once, then recovers a revision", async t => {
  const { db, runId, deliver, makePreview, dispatch, sent, reads, verify, draft } = await interrupted(t);
  await verify();
  await verify();
  assert.equal(reads.length, 2);
  assert.equal(reads[1].searchParams.get("head"), pilot.playground.github.owner + ":" + runId);
  assert.equal(reads[1].searchParams.get("base"), draft.base.ref);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_publications").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_revisions").get()?.n, 1);
  await dispatch();
  assert.equal(sent.length, 1);
  assert.match(sent[0].image!.caption, /Preview 1/);
  await deliver(reply("change", "darker"));
  const next = makePreview(2);
  await workOnce(db, pilot, async ({ checkpoint }) => { checkpoint(next); throw new Error("lost response"); });
  draft.head.sha = next.sha;
  db.exec("UPDATE jobs SET available_at = 0 WHERE status = 'queued'");
  await verify();
  assert.ok(reads.at(-1)?.pathname.endsWith("/pulls/10"));
  assert.equal(db.prepare("SELECT revision FROM wa_runs").get()?.revision, 2);
  await dispatch();
  assert.equal(sent.length, 2);
  assert.match(sent[1].image!.caption, /Preview 2/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a changed remote head stays on hold until a scoped read-only recheck succeeds", async t => {
  const { db, verify, preview, runId, draft, dispatch, sent } = await interrupted(t);
  draft.head.sha = "9".repeat(40);
  for (let attempt = 0; attempt < 3; attempt++) {
    db.exec("UPDATE jobs SET available_at = 0 WHERE status = 'queued'");
    await verify();
  }
  assert.equal(db.prepare("SELECT count(*) n FROM wa_publications WHERE state='unknown'").get()?.n, 1);
  assert.equal(db.prepare("SELECT status FROM jobs").get()?.status, "failed");
  await dispatch();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text!.body, /couldn’t confirm this change on GitHub/);
  assert.throws(() => recheckPublication(db, { ...scope, repoId: "other" }, runId, "admin"), /in scope/);
  draft.head.sha = preview.sha;
  recheckPublication(db, scope, runId, "admin");
  await verify();
  assert.equal(db.prepare("SELECT count(*) n FROM wa_publications WHERE state='unknown'").get()?.n, 0);
  await dispatch();
  assert.equal(sent.length, 2);
  assert.match(sent[1].image!.caption, /Preview 1/);
});

test("operator read-back after STOP and START releases a verified draft without reviving delivery", async t => {
  const { db, runId, deliver, verify, reads, dispatch, sent, draft, preview } = await interrupted(t);
  await deliver(message("off", "STOP", 5));
  await verify();
  assert.equal(reads.length, 0);
  assert.equal(db.prepare("SELECT state FROM wa_publications").get()?.state, "unknown");
  await deliver(message("back", "START", 6));
  draft.head.sha = "9".repeat(40);
  recheckPublication(db, scope, runId, "admin");
  await verify();
  assert.equal(db.prepare("SELECT state FROM wa_publications").get()?.state, "unknown");
  draft.head.sha = preview.sha;
  recheckPublication(db, scope, runId, "admin");
  db.exec("UPDATE jobs SET status='running' WHERE status='queued'");
  recoverPreviewJobs(db, pilot.keys.encryption);
  await verify();
  await verify();
  assert.equal(reads.length, 4);
  assert.equal(db.prepare("SELECT 1 FROM wa_publications").get(), undefined);
  assert.equal(db.prepare("SELECT active_job_id FROM wa_runs").get()?.active_job_id, null);
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "exited");
  assert.equal(db.prepare("SELECT commit_sha FROM wa_revisions").get()?.commit_sha, preview.sha);
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE state='pending'").get(), undefined);
  await dispatch();
  assert.equal(sent.length, 0);
});

test("recovery rejects changed proof bytes and does not publish an image", async t => {
  const { db, root, verify, preview, dispatch, sent } = await interrupted(t);
  writeFileSync(join(root, "proof", preview.key.split("/")[0], "after-phone.png"), "broken");
  await verify();
  await dispatch();
  assert.equal(sent.length, 0);
  assert.equal(db.prepare("SELECT revision FROM wa_runs").get()?.revision, 0);
  assert.equal(db.prepare("SELECT error FROM jobs").get()?.error, "publication_checking");
});
