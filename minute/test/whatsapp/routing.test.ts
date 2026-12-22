import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { day } from "../../src/whatsapp/delivery.js";
import { handoffOnce, recoverHandoffs } from "../../src/whatsapp/handoff.js";
import { checkOutcome } from "../../src/whatsapp/outcomes.js";
import { pruneRecords } from "../../src/whatsapp/retention.js";
import { grantRequester, issueInvitation, revokeRequester } from "../../src/whatsapp/identity.js";
import { dispatchOne } from "../../src/whatsapp/transport.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { config, fixture, message, payload, scope, sender, time } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

function tap(event: string, id: string, prompt = 2, kind = "button") {
  const type = kind + "_reply";
  return {
    ...reply(event, "", prompt), type: "interactive",
    interactive: { type, [type]: { id, title: "untrusted" } },
  };
}

async function first(t: TestContext) {
  const app = await setup(t);
  const preview = app.makePreview(1);
  await workOnce(app.db, pilot, async () => preview);
  await app.dispatch();
  return { ...app, preview };
}

async function two(t: TestContext) {
  const app = await first(t);
  await app.deliver(message("second", "NEW green button", 4));
  await workOnce(app.db, pilot, async () => ({ ...app.makePreview(2), number: 11 }));
  await app.dispatch();
  return app;
}

async function approval(t: TestContext) {
  const app = await first(t);
  await app.deliver(reply("ask", "APPROVE"));
  await app.dispatch();
  const prompt = app.sent[1].interactive!;
  assert.equal(prompt.type, "button");
  assert.match(prompt.body.text, /#10 · Preview 1/);
  const button = prompt.action.buttons[0].reply;
  assert.equal(button.title, "Approve preview");
  assert.match(button.id, /^[\w-]{32}$/);
  assert.equal(app.db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  return { ...app, id: button.id };
}

function github(runId: string) {
  const head = {
    node: "pr-node", number: 10, open: true, draft: true, sha: "1".repeat(40), branch: runId,
    base: pilot.playground.github.defaultBranch, repoId: "4", baseRepoId: "4",
  };
  const comments: { sha: string; body: string }[] = [];
  const ready: string[] = [];
  const api = {
    head: async () => ({ ...head }),
    hasReview: async (sha: string, body: string) => comments.some(c => c.sha === sha && c.body === body),
    comment: async (sha: string, body: string) => { comments.push({ sha, body }); },
    markReady: async (node: string) => { ready.push(node); head.draft = false; },
  };
  return { head, comments, ready, api, connect: async () => api };
}

test("approval is one-use, locks the preview, and only confirms handoff after GitHub verification", async t => {
  const { db, runId, deliver, dispatch, sent, id } = await approval(t);
  const gh = github(runId);
  await deliver(tap("yes1", id), tap("yes1", id), tap("yes2", id), reply("late", "darker"));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='handoff'").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='iterate'").get()?.n, 0);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "pending");
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "working");
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE effect_key LIKE 'handoff/%'").get(), undefined);
  await Promise.all([handoffOnce(db, pilot, gh.connect), handoffOnce(db, pilot, gh.connect)]);
  assert.equal(gh.comments.length, 1);
  assert.equal(gh.comments[0].sha, gh.head.sha);
  assert.match(gh.comments[0].body, /preview 1 at commit 1{40}/);
  assert.ok(![sender, runId, id, "paint the header"].some(value => gh.comments[0].body.includes(value)));
  assert.deepEqual(gh.ready, ["pr-node"]);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "done");
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "handed_off");
  assert.equal(db.prepare("SELECT active_job_id FROM wa_runs").get()?.active_job_id, null);
  await dispatch();
  assert.match(sent[2].text!.body, /already approved this version/);
  await dispatch();
  assert.match(sent[3].text!.body, /Preview 1 for #10 is ready/);
  await deliver(reply("edit-after", "darker"), tap("again", id));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

async function handedOff(t: TestContext) {
  const request = await approval(t);
  await request.deliver(tap("yes1", request.id));
  await handoffOnce(request.db, pilot, github(request.runId).connect);
  await request.dispatch();
  return request;
}

test("only a signed, matching GitHub callback wakes a check, then one verified outcome closes the run", async t => {
  const { db, runId, app, dispatch, sent } = await handedOff(t);
  await checkOutcome(db, pilot, async () => undefined);
  const callback = (delivery: string, repo = 4, sha = "1".repeat(40), secret = config.WHATSAPP_GITHUB_WEBHOOK_SECRET) => {
    const raw = JSON.stringify({
      repository: { id: repo }, action: "closed",
      pull_request: { number: 10, head: { ref: runId, sha }, merged: false },
    });
    return app.inject({
      method: "POST", url: "/webhooks/whatsapp/github", payload: raw,
      headers: {
        "content-type": "application/json", "x-github-delivery": delivery, "x-github-event": "pull_request",
        "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(raw).digest("hex"),
      },
    });
  };
  assert.equal((await callback("wrong", 4, "1".repeat(40), "other")).statusCode, 401);
  await callback("wrong-repo", 9);
  await callback("wrong-sha", 4, "2".repeat(40));
  assert.equal(db.prepare("SELECT 1 FROM wa_github_receipts").get(), undefined);
  assert.equal((await callback("match")).statusCode, 200);
  assert.equal((await callback("match")).statusCode, 200);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_github_receipts").get()?.n, 1);
  assert.equal(db.prepare("SELECT 1 FROM wa_outcomes").get(), undefined);
  const old = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "test";
  t.after(() => {
    if (old === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = old;
  });
  let merged: boolean | undefined;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!url.endsWith("/pulls/10")) return Response.json({ id: 4 });
    return Response.json({
      number: 10, state: "closed", merged,
      head: { ref: runId, repo: { id: 4 }, sha: "1".repeat(40) },
      base: { ref: pilot.playground.github.defaultBranch, repo: { id: 4 } },
    });
  });
  await checkOutcome(db, pilot);
  assert.equal(db.prepare("SELECT 1 FROM wa_outcomes").get(), undefined);
  merged = true;
  await callback("confirmed");
  await checkOutcome(db, pilot);
  await callback("late");
  await checkOutcome(db, pilot, async () => "closed");
  assert.equal(db.prepare("SELECT outcome FROM wa_outcomes").get()?.outcome, "merged");
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "exited");
  await dispatch();
  await dispatch();
  assert.equal(sent.length, 4);
  assert.match(sent[3].text!.body, /Engineering merged/);
  const now = Date.now();
  assert.equal(pruneRecords(db, now + day).scrubbed, 1);
  assert.equal(pruneRecords(db, now + 31 * day).purged, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("SELECT 1 FROM wa_github_receipts").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_outcomes").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM jobs").get(), undefined);
});

test("polling handles changes requested after STOP without sending a notification", async t => {
  const { db, deliver, dispatch, sent } = await handedOff(t);
  await deliver(message("stop", "STOP", 20));
  await checkOutcome(db, pilot, async () => "changes_requested");
  await dispatch();
  assert.equal(sent.length, 3);
  assert.equal(db.prepare("SELECT outcome FROM wa_outcomes").get()?.outcome, "changes_requested");
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE effect_key LIKE 'outcome/%'").get()?.state, "suppressed");
});

test("outcome polling validates stored ownership before and after the GitHub lookup", async t => {
  const { db } = await handedOff(t);
  const original = String(db.prepare("SELECT data FROM runs").get()?.data);
  const bad = JSON.stringify({ ...JSON.parse(original), requesterId: "different-member" });
  let calls = 0;
  for (const data of [bad, "{"]) {
    db.prepare("UPDATE runs SET data=?").run(data);
    db.exec("UPDATE wa_runs SET check_after_ms=0");
    await checkOutcome(db, pilot, async () => { calls++; return "merged"; });
    assert.equal(calls, 0);
  }
  db.prepare("UPDATE runs SET data=?").run(original);
  db.exec("UPDATE wa_runs SET check_after_ms=0");
  await checkOutcome(db, pilot, async () => {
    calls++;
    db.prepare("UPDATE runs SET data=?").run(bad);
    return "merged";
  });
  assert.equal(calls, 1);
  assert.equal(db.prepare("SELECT 1 FROM wa_outcomes").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE effect_key LIKE 'outcome/%'").get(), undefined);
});

test("revocation during polling discards the outcome and never schedules delivery", async t => {
  const { db, grantId } = await handedOff(t);
  await checkOutcome(db, pilot, async () => {
    revokeRequester(db, scope, grantId, "operator");
    return "closed";
  });
  assert.equal(db.prepare("SELECT 1 FROM wa_outcomes").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE effect_key LIKE 'outcome/%'").get(), undefined);
});

test("a delayed STOP invalidates a queued approval despite a later opt-in", async t => {
  const { db, id, runId, deliver } = await approval(t);
  const gh = github(runId);
  await deliver(tap("approve", id), message("restart", "START", 10), message("late", "STOP", 9));
  await handoffOnce(db, pilot, gh.connect);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "blocked");
  assert.equal(gh.comments.length + gh.ready.length, 0);
});

test("expired buttons return a generic notice only to an eligible requester", async t => {
  const { db, id, deliver, dispatch, sent } = await approval(t);
  db.exec("UPDATE wa_actions SET expires_ms = 0");
  await deliver({ ...tap("outsider", id), from_user_id: "US.999" });
  assert.equal(db.prepare("SELECT id FROM wa_outbox WHERE state='pending'").get(), undefined);
  await deliver(tap("expired", id), tap("expired", id));
  await dispatch();
  assert.match(sent[2].text!.body, /unavailable/i);
  assert.doesNotMatch(sent[2].text!.body, /#10|Blue header|https?:/);
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
});

test("wrong sender, forged, expired, forwarded, mismatched and textual confirmations have no authority", async t => {
  const { db, id, deliver } = await approval(t);
  await deliver(
    { ...tap("other", id), from_user_id: "US.999" }, tap("wrong", id, 1), tap("forged", "a".repeat(32)),
    { ...tap("forward", id), context: { forwarded: true, id: "wamid.out2" } },
    { ...tap("missing", id), context: undefined }, tap("wrong-type", id, 2, "list"),
    reply("plain", "yes", 2), reply("typed", id, 2), message("bare", "APPROVE", 8),
  );
  assert.equal(db.prepare("SELECT 1 FROM wa_actions WHERE used_event_id IS NOT NULL").get(), undefined);
  db.exec("UPDATE wa_actions SET expires_ms = 0");
  await deliver(tap("expired", id));
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
});

test("a failed prompt cannot approve until stronger delivery evidence arrives for the same message", async t => {
  const { db, deliver, dispatch, sent, receipt, runId } = await first(t);
  await deliver(reply("ask", "APPROVE"));
  await receipt(1, "failed");
  await receipt(1, "read");
  await dispatch();
  const id = sent[1].interactive!.action.buttons[0].reply.id;
  await receipt(2, "failed");
  await deliver(tap("too-early", id));
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  await receipt(2, "delivered");
  await deliver(tap("ok", id));
  const gh = github(runId);
  await handoffOnce(db, pilot, gh.connect);
  assert.equal(gh.comments.length, 1);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "done");
});

test("a second START after confirmation preserves sign-off for the same version", async t => {
  const { db, runId, id, deliver } = await approval(t);
  await deliver(tap("ok", id), message("again", "START", 9));
  const gh = github(runId);
  await handoffOnce(db, pilot, gh.connect);
  assert.equal(gh.comments.length, 1);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "done");
});

test("an intervening edit permanently invalidates approval even if the edit fails", async t => {
  const { db, deliver, id } = await approval(t);
  await deliver(reply("edit", "darker"), tap("lost-race", id));
  await workOnce(db, pilot, async () => undefined);
  await deliver(tap("late", id));
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "proof");
});

test("a failed enqueue rolls back the approval, audit, control consumption and inbound receipt", async t => {
  const { db, post, id } = await approval(t);
  db.exec(`CREATE TRIGGER fail_handoff BEFORE INSERT ON jobs WHEN NEW.type = 'handoff'
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  const raw = JSON.stringify(payload(tap("ok", id)));
  assert.equal((await post(raw)).statusCode, 503);
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_audit WHERE action='approve'").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_events WHERE wamid='wamid.ok'").get(), undefined);
  assert.equal(db.prepare("SELECT used_event_id FROM wa_actions").get()?.used_event_id, null);
  db.exec("DROP TRIGGER fail_handoff");
  assert.equal((await post(raw)).statusCode, 200);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_approvals").get()?.n, 1);
});

for (const reason of ["closed window", "failed receipt"]) {
  test(`REQUESTS retrieves the stored preview after a ${reason} without enabling unseen edits`, async t => {
    const { db, deliver, dispatch, sent, makePreview, receipt } = await setup(t);
    await workOnce(db, pilot, async () => makePreview(1));
    if (reason === "closed window") db.prepare("UPDATE wa_contacts SET last_user_ms=?").run(Date.now() - day);
    await dispatch();
    if (reason === "failed receipt") await receipt(1, "failed");
    let count = sent.length;
    await deliver(message("edit", "make it darker", 4), message("approve", "APPROVE", 5), message("list", "REQUESTS", 6));
    assert.equal(db.prepare("SELECT 1 FROM jobs WHERE type='iterate'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM wa_actions WHERE action='approve'").get(), undefined);
    assert.equal(db.prepare("SELECT source_id FROM wa_actions WHERE action='select'").get()?.source_id, null);
    await dispatch();
    assert.equal(sent[count++].interactive!.action.buttons[0].reply.title, "Start request");
    await dispatch();
    assert.match(sent[count++].text!.body, /Send REQUESTS to see your previews/);
    await dispatch();
    const rows = sent[count].interactive!.action.sections[0].rows;
    assert.deepEqual(rows.map(row => row.title), ["#10 · v1"]);
    await deliver(tap("choose", rows[0].id, count + 1, "list"), tap("reuse", rows[0].id, count + 1, "list"));
    await dispatch();
    await dispatch();
    assert.equal(sent.length, count + 2);
    assert.match(sent[count + 1].image!.caption, /Preview 1 · desktop/);
    await deliver(reply("valid-edit", "darker", count + 2));
    assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='iterate'").get()?.n, 1);
  });
}

test("RESEND recovers a suppressed proof once and repeats an uncertain send only when asked", async t => {
  const { db, deliver, dispatch, sent, makePreview, graph } = await setup(t);
  const offset = day / 1000;
  t.mock.timers.enable({ apis: ["Date"], now: (time + offset + 6) * 1000 });
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatch();
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE revision=1").get()?.state, "suppressed");
  t.mock.timers.tick(5000);
  await deliver(message("get", "RESEND", offset + 7), message("again", "RESEND", offset + 8));
  assert.equal(db.prepare("SELECT count(*) n FROM wa_outbox WHERE state='pending' AND effect_key GLOB 'resend/*'").get()?.n, 1);
  await dispatchOne(db, pilot, { ...graph, send: async () => ({ state: "unknown" }) });
  assert.equal(db.prepare("SELECT state FROM wa_outbox WHERE effect_key GLOB 'resend/*'").get()?.state, "unknown");
  for (let n = 0; n < 3; n++) await dispatch();
  assert.equal(sent.some(item => item.image), false);
  assert.match(sent.at(-1)!.text!.body, /not sure preview 1 reached you/);
  await deliver(message("retry", "RESEND", offset + 9));
  assert.equal(db.prepare("SELECT count(*) n FROM wa_outbox WHERE state='unknown'").get()?.n, 1);
  for (let n = 0; n < 2; n++) await dispatch();
  assert.ok(sent.some(item => item.image || item.interactive));
});

test("a clear single request accepts feedback while an unknown quote never falls back to it", async t => {
  const { db, deliver, runId } = await first(t);
  db.prepare("UPDATE wa_outbox SET updated_ms=? WHERE state='accepted'").run((time + 4) * 1000);
  await deliver(reply("bad", "other edit", 99), message("edit", "darker", 6));
  assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.bad'").get()?.decision, "unknown_quote");
  const job = db.prepare("SELECT run_id, payload FROM jobs WHERE type='iterate'").get();
  assert.equal(job?.run_id, runId);
  assert.equal(JSON.parse(String(job?.payload)).text, "darker");
});

test("a request closed while feedback is in transit does not redirect it to the remaining request", async t => {
  const { db, deliver, dispatch, sent } = await two(t);
  db.prepare("UPDATE wa_outbox SET updated_ms=? WHERE state='accepted'").run((time + 4) * 1000);
  await deliver(reply("close", "CLOSE", 2));
  await dispatch();
  await deliver(tap("close-now", sent[2].interactive!.action.buttons[0].reply.id, 3), message("delayed", "red", 6));
  assert.equal(db.prepare("SELECT decision FROM wa_events WHERE wamid='wamid.delayed'").get()?.decision, "selection");
  assert.equal(db.prepare("SELECT 1 FROM jobs WHERE type='iterate'").get(), undefined);
});

test("an unreadable handoff checkpoint is held without writing to GitHub or preventing revocation", async t => {
  const { db, deliver, grantId, id } = await approval(t);
  await deliver(tap("accept", id));
  db.exec("UPDATE jobs SET payload='{' WHERE type='handoff'");
  let connects = 0;
  await handoffOnce(db, pilot, async () => { connects++; throw new Error("unexpected write"); });
  assert.equal(connects, 0);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "unknown");
  assert.equal(db.prepare("SELECT status FROM jobs WHERE type='handoff'").get()?.status, "failed");
  assert.ok(revokeRequester(db, scope, grantId, "admin"));
});

test("handoff refuses a changed head and never promotes a different commit", async t => {
  const { db, runId, deliver, id, sent, dispatch } = await approval(t);
  const gh = github(runId);
  gh.head.sha = "2".repeat(40);
  await deliver(tap("ok", id));
  await handoffOnce(db, pilot, gh.connect);
  assert.equal(gh.comments.length, 0);
  assert.equal(gh.ready.length, 0);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "blocked");
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "proof");
  await dispatch();
  assert.match(sent[2].text!.body, /couldn’t confirm/);
});

test("a blocked handoff can be approved again, answers every attempt, and hands off once", async t => {
  const { db, runId, deliver, id, sent, dispatch } = await approval(t);
  const gh = github(runId);
  gh.head.sha = "2".repeat(40);
  await deliver(tap("ok1", id));
  await handoffOnce(db, pilot, gh.connect);
  await dispatch();
  assert.match(sent[2].text!.body, /Nothing was sent.*Reply APPROVE/);
  await deliver(tap("ok1-again", id)); // The spent button cannot approve again.
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "blocked");
  await deliver(reply("ask2", "APPROVE"));
  await dispatch();
  await deliver(tap("ok2", sent[3].interactive!.action.buttons[0].reply.id, 4));
  await handoffOnce(db, pilot, gh.connect);
  await dispatch();
  assert.match(sent[4].text!.body, /Nothing was sent/); // The second failure is not dropped as a duplicate.
  assert.equal(gh.comments.length, 0);
  gh.head.sha = "1".repeat(40);
  await deliver(reply("ask3", "looks good"));
  await dispatch();
  const last = sent[5].interactive!.action.buttons[0].reply.id;
  await deliver(tap("ok3", last, 6), tap("ok3-again", last, 6));
  await handoffOnce(db, pilot, gh.connect);
  await dispatch();
  assert.equal(gh.comments.length, 1);
  assert.deepEqual({ ...db.prepare("SELECT count(*) n, max(handoff) handoff FROM wa_approvals").get() }, { n: 1, handoff: "done" });
  assert.match(sent[6].text!.body, /ready for engineering review/);
  assert.deepEqual(db.prepare("SELECT result FROM wa_audit WHERE action = 'handoff' ORDER BY rowid").all().map(row => row.result),
    ["blocked", "blocked", "done"]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a missing proof blocks handoff before GitHub access", async t => {
  const { db, root, preview, id, deliver } = await approval(t);
  writeFileSync(join(root, "proof", preview.key.split("/")[0], "after.png"), "different");
  await deliver(tap("ok", id));
  let contacted = false;
  await handoffOnce(db, pilot, async () => { contacted = true; throw new Error(); });
  assert.equal(contacted, false);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "blocked");
});

test("recovery after lost GitHub responses reconciles without repeating either remote write", async t => {
  const { db, deliver, runId, id } = await approval(t);
  const gh = github(runId);
  const { comment, markReady } = gh.api;
  gh.api.comment = async (sha, body) => { await comment(sha, body); throw new Error("lost response"); };
  gh.api.markReady = async node => { await markReady(node); throw new Error("lost response"); };
  await deliver(tap("ok", id));
  await handoffOnce(db, pilot, gh.connect);
  for (let i = 0; i < 2; i++) {
    assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "pending");
    db.exec("UPDATE jobs SET status='running' WHERE type='handoff'");
    recoverHandoffs(db);
    await handoffOnce(db, pilot, gh.connect);
  }
  assert.equal(gh.comments.length, 1);
  assert.equal(gh.ready.length, 1);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "done");
});

for (const lost of [false, true]) {
  test(`a PR closed immediately after ready reaches the outcome poll with ${lost ? "a lost" : "a successful"} response`, async t => {
    const { db, deliver, runId, id, sent, dispatch } = await approval(t);
    const gh = github(runId);
    const { markReady } = gh.api;
    gh.api.markReady = async node => {
      await markReady(node);
      gh.head.open = false;
      if (lost) throw new Error("lost response");
    };
    await deliver(tap("ok", id));
    await handoffOnce(db, pilot, gh.connect);
    db.exec("UPDATE jobs SET available_at=0 WHERE type='handoff'");
    await handoffOnce(db, pilot, gh.connect);
    assert.equal(gh.comments.length, 1);
    assert.deepEqual(gh.ready, ["pr-node"]);
    assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "done");
    await dispatch();
    assert.equal(sent.length, 2);
    let polls = 0;
    const outcome = lost ? "closed" : "merged";
    await checkOutcome(db, pilot, async () => { polls++; return outcome; });
    await checkOutcome(db, pilot, async () => { polls++; return outcome; });
    await dispatch();
    assert.equal(polls, 1);
    assert.equal(sent.length, 3);
    assert.match(sent[2].text!.body, lost ? /without merging/ : /Engineering merged/);
  });
}

for (const reason of ["changed SHA", "missing review", "closed before sign-off"]) {
  test(`a closed PR with ${reason} cannot report a successful handoff`, async t => {
    const { db, deliver, runId, id } = await approval(t);
    const gh = github(runId);
    const { markReady } = gh.api;
    if (reason === "closed before sign-off") gh.head.open = false;
    gh.api.markReady = async node => {
      await markReady(node);
      gh.head.open = false;
      if (reason === "changed SHA") gh.head.sha = "9".repeat(40);
      else gh.api.hasReview = async () => false;
      throw new Error("lost response");
    };
    await deliver(tap("ok", id));
    for (let i = 0; i < 3; i++) {
      db.exec("UPDATE jobs SET available_at=0 WHERE type='handoff'");
      await handoffOnce(db, pilot, gh.connect);
    }
    const before = reason === "closed before sign-off";
    assert.equal(gh.comments.length, before ? 0 : 1);
    assert.equal(gh.ready.length, before ? 0 : 1);
    assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, before ? "blocked" : "unknown");
    await checkOutcome(db, pilot, async () => assert.fail("unverified closure"));
  });
}

test("lost sign-off without a matching GitHub review becomes unknown and never repeats", async t => {
  const { db, deliver, runId, id } = await approval(t);
  const gh = github(runId);
  let attempts = 0;
  gh.api.comment = async () => { attempts++; throw new Error("timeout"); };
  await deliver(tap("ok", id));
  for (let i = 0; i < 4; i++) {
    db.exec("UPDATE jobs SET available_at = 0 WHERE type = 'handoff'");
    await handoffOnce(db, pilot, gh.connect);
  }
  assert.equal(attempts, 1);
  assert.equal(gh.ready.length, 0);
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "unknown");
  await deliver(reply("late", "darker"));
  assert.equal(db.prepare("SELECT 1 FROM jobs WHERE type='iterate'").get(), undefined);
});

test("revocation after a review prevents ready-for-review and user confirmation", async t => {
  const { db, deliver, runId, grantId, id } = await approval(t);
  const gh = github(runId);
  const { comment } = gh.api;
  gh.api.comment = async (sha, body) => {
    await comment(sha, body);
    revokeRequester(db, scope, grantId, "admin");
  };
  await deliver(tap("ok", id));
  await handoffOnce(db, pilot, gh.connect);
  assert.equal(gh.ready.length, 0);
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE state='pending'").get(), undefined);
  assert.equal(db.prepare("SELECT active_job_id FROM wa_runs").get()?.active_job_id, null);
});

test("ambiguous feedback stays encrypted until a single request is selected, with sibling choices expired", async t => {
  const { db, deliver, dispatch, sent, runId } = await two(t);
  const ask = message("bare", "darker please", 6);
  await deliver(ask, ask);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
  const selection = db.prepare("SELECT encrypted FROM wa_selections").get();
  assert.ok(selection?.encrypted instanceof Uint8Array && !Buffer.from(selection.encrypted).includes("darker"));
  await dispatch();
  const prompt = sent[2].interactive!;
  assert.equal(prompt.type, "list");
  const rows = prompt.action.sections[0].rows;
  assert.deepEqual(rows.map(row => row.title), ["#11 · v1", "#10 · v1", "Start a new request"]);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_outbox WHERE run_id IS NULL").get()?.n, 1);
  await deliver(tap("wrong", rows[1].id, 2, "list"), tap("pick", rows[1].id, 3, "list"),
    tap("sibling", rows[0].id, 3, "list"), tap("fresh", rows[2].id, 3, "list"), tap("reuse", rows[1].id, 3, "list"));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='start'").get()?.n, 2);
  assert.equal(db.prepare("SELECT 1 FROM wa_media WHERE encrypted IS NOT NULL").get(), undefined);
  const edits = db.prepare("SELECT run_id,payload FROM jobs WHERE type='iterate'").all();
  assert.equal(edits.length, 1);
  assert.equal(edits[0].run_id, runId);
  assert.equal(JSON.parse(String(edits[0].payload)).text, "darker please");
  assert.equal(db.prepare("SELECT 1 FROM wa_selections").get(), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM wa_actions WHERE used_event_id IS NOT NULL").get()?.n, 1);
  await deliver(reply("independent", "larger", 2));
  assert.equal(db.prepare("SELECT count(DISTINCT run_id) n FROM jobs WHERE type='iterate'").get()?.n, 2);
});

test("stale list choices cannot retarget an edit after a new preview or opt-out", async t => {
  const { db, deliver, dispatch, sent, makePreview } = await two(t);
  await deliver(message("bare", "darker", 6));
  await dispatch();
  const rows = sent[2].interactive!.action.sections[0].rows;
  await deliver(reply("edit", "smaller"));
  await workOnce(db, pilot, async () => makePreview(3));
  await deliver(tap("stale", rows[1].id, 3, "list"), message("off", "STOP", 9), message("on", "START", 10),
    { ...tap("old-list", rows[0].id, 3, "list"), timestamp: String(Math.floor(Date.now() / 1000)) });
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='iterate'").get()?.n, 1);
  assert.equal(db.prepare("SELECT 1 FROM wa_selections").get(), undefined);
});

test("a bare approval can only redisplay a selected preview and CLOSE affects just the quoted request", async t => {
  const { db, deliver, dispatch, sent } = await two(t);
  await deliver(message("generic", "looks good", 6));
  await dispatch();
  const rows = sent[2].interactive!.action.sections[0].rows;
  await deliver(tap("see", rows[0].id, 3, "list"));
  await dispatch();
  assert.match(sent[3].image!.caption, /#11/);
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  await deliver(reply("close", "CLOSE", 2));
  await dispatch();
  await deliver(tap("confirm-close", sent[4].interactive!.action.buttons[0].reply.id, 5));
  assert.equal(db.prepare("SELECT status FROM runs WHERE pr_number=11").get()?.status, "exited");
  assert.equal(db.prepare("SELECT status FROM runs WHERE pr_number=10").get()?.status, "proof");
  assert.equal(db.prepare("SELECT consent FROM wa_contacts").get()?.consent, "allowed");
});

test("a second granted sender has an independent list and cannot use the first sender's prompt or quote", async t => {
  const { db, id, deliver, dispatch, sent, makePreview } = await approval(t);
  const second = "US.99123";
  t.mock.timers.enable({ apis: ["Date"], now: (time + 10) * 1000 });
  const invite = issueInvitation(db, "ep", "directory/other", "admin");
  await deliver(message("link2", "LINK " + invite.token, 10, second));
  t.mock.timers.reset();
  const binding = db.prepare("SELECT id FROM wa_bindings WHERE member_id=?").get(invite.memberId);
  grantRequester(db, scope, String(binding?.id), "admin", (time + 11) * 1000);
  await deliver(message("yes2", "START", 12, second), message("new2", "NEW Edit", 13, second));
  await workOnce(db, pilot, async () => ({ ...makePreview(2), number: 12 }));
  await dispatch();
  const time2 = String(time + 14);
  await deliver({ ...tap("other", id), from_user_id: second, timestamp: time2 },
    { ...reply("other2", "darker"), from_user_id: second, timestamp: time2 },
    message("list2", "REQUESTS", 14, second));
  await dispatch();
  assert.equal(sent[3].recipient, second);
  assert.match(sent[3].text!.body, /unavailable/i);
  assert.doesNotMatch(sent[3].text!.body, /#10|Blue header/);
  await dispatch();
  assert.equal(sent[4].recipient, second);
  assert.deepEqual(sent[4].interactive!.action.sections[0].rows.map(row => row.title), ["#12 · v1"]);
  assert.equal(db.prepare("SELECT 1 FROM wa_approvals").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM jobs WHERE type='iterate'").get(), undefined);
  await deliver(tap("owner", id));
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "pending");
});

test("a selection waiting in the outbox only displays candidates that are still current", async t => {
  const { deliver, dispatch, sent } = await two(t);
  await deliver(message("list", "REQUESTS", 9), reply("tweak", "darker", 2));
  await dispatch();
  assert.deepEqual(sent[2].interactive!.action.sections[0].rows.map(row => row.title), ["#10 · v1"]);
});

test("an opt-out after confirmation releases the handoff without sending or reviving the job", async t => {
  const { id, deliver, db, runId } = await approval(t);
  const gh = github(runId);
  await deliver(tap("ok", id), message("off", "STOP", 9), message("on", "START", 10));
  await handoffOnce(db, pilot, gh.connect);
  assert.equal(gh.comments.length, 0);
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "proof");
  assert.equal(db.prepare("SELECT handoff FROM wa_approvals").get()?.handoff, "blocked");
  assert.equal(db.prepare("SELECT 1 FROM wa_outbox WHERE state='pending'").get(), undefined);
});

test("version two signs only its SHA via Octokit and promotes the matching draft without merging", async t => {
  const { id, deliver, db, runId, makePreview, sent, dispatch } = await approval(t);
  await deliver(reply("edit", "lighter"));
  await workOnce(db, pilot, async () => makePreview(2));
  await dispatch();
  await deliver(tap("obsolete", id), reply("approve2", "approve", 3));
  await dispatch();
  assert.match(sent[3].text!.body, /unavailable/i);
  await dispatch();
  await deliver(tap("tap2", sent[4].interactive!.action.buttons[0].reply.id, 5));
  assert.equal(db.prepare("SELECT revision FROM wa_approvals").get()?.revision, 2);
  const prior = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "local-test-token";
  t.after(() => {
    if (prior === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prior;
  });
  const { owner, repo, defaultBranch } = pilot.playground.github;
  const base = `/repos/${owner}/${repo}`;
  const writes: { path: string; data: Record<string, unknown> }[] = [];
  const head = {
    number: 10, node_id: "a-node", draft: true, merged: false, state: "open",
    head: { ref: runId, repo: { id: 4 }, sha: "2".repeat(40) }, base: { ref: defaultBranch, repo: { id: 4 } },
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (init.method === "POST") writes.push({ path, data: JSON.parse(String(init.body)) });
    if (path === base) return Response.json({ id: 4 });
    if (path === base + "/pulls/10") return Response.json(head);
    if (path === base + "/pulls/10/reviews") {
      return Response.json(init.method === "POST" ? { id: 1 } : [{ ...writes[0].data, state: "COMMENTED" }]);
    }
    if (path === "/graphql") {
      head.draft = false;
      return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { id: "a-node" } } } });
    }
    throw new Error("Unexpected GitHub call");
  });
  await handoffOnce(db, pilot);
  assert.deepEqual(writes.map(w => w.path), [base + "/pulls/10/reviews", "/graphql"]);
  assert.equal(writes[0].data.commit_id, head.head.sha);
  assert.equal(writes[0].data.event, "COMMENT");
  assert.match(String(writes[1].data.query), /markPullRequestReadyForReview/);
  assert.deepEqual(writes[1].data.variables, { id: "a-node" });
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "handed_off");
});

const starts = (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  db.prepare("SELECT s.data FROM wa_runs r JOIN runs s ON s.id = r.run_id ORDER BY r.rowid").all()
    .map(row => JSON.parse(String(row.data)).request);

for (const text of ["make the header blue", "Link colour should be green", "Close button is too small",
  "Stop the banner from moving", "Close the gap under the header", "yes, make it blue", "हेडर नीला करो"]) {
  test(`a first request needs no prefix: ${text}`, async t => {
    const { db, deliver, enroll } = fixture(t);
    await enroll();
    const ask = message("ask", text, 3);
    await deliver(message("yes", "START", 2), ask, ask);
    assert.deepEqual(starts(db), [text]);
    assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE type='start'").get()?.n, 1);
  });
}

test("greetings, commands and reactions never start a request", async t => {
  const { db, deliver, enroll } = fixture(t);
  await enroll();
  const texts = ["hi", "Hello!", "thanks 🙏", "👍", "help", "undo that", "looks good", "approve", "yes", "no",
    "MOBILE", "RESEND", "CLOSE", "REQUESTS", "NEW", "confirm", "stop the messages", "close the request",
    "stop the build", "approve and merge it", "yes please", "cancel the last one"];
  await deliver(message("yes", "START", 2), ...texts.map((text, i) => message("t" + i, text, 3)));
  assert.deepEqual(starts(db), []);
  await deliver(message("off", "STOP", 4), message("late", "make the header blue", 5));
  assert.deepEqual(starts(db), []);
});

test("a plain message during a build asks once before starting separate work", async t => {
  const { db, deliver, dispatch, sent } = await setup(t);
  // The first request is queued but has no preview, so this could be either feedback or new work.
  await deliver(message("next", "make the footer green", 6));
  assert.equal(starts(db).length, 1);
  const draft = db.prepare("SELECT encrypted FROM wa_media").get();
  assert.ok(draft?.encrypted instanceof Uint8Array && !Buffer.from(draft.encrypted).includes("footer"));
  await dispatch();
  assert.match(sent[0].interactive!.body.text, /new request\?\n“make the footer green”/);
  const { id, title } = sent[0].interactive!.action.buttons[0].reply;
  assert.equal(title, "Start request");
  await deliver(tap("wrong", id, 9));
  assert.equal(starts(db).length, 1);
  await deliver(tap("ok", id, 1), tap("again", id, 1));
  assert.deepEqual(starts(db), ["paint the header blue", "make the footer green"]);
  assert.equal(db.prepare("SELECT encrypted FROM wa_media").get()?.encrypted, null);
});

test("an opt-out cancels an unconfirmed new request", async t => {
  const { db, deliver, dispatch, sent } = await setup(t);
  await deliver(message("next", "make the footer green", 6));
  await dispatch();
  const { id } = sent[0].interactive!.action.buttons[0].reply;
  await deliver(message("off", "STOP", 7), message("on", "START", 8), { ...tap("ok", id, 1), timestamp: String(time + 9) });
  assert.equal(starts(db).length, 1);
});

test("choosing a new request from the list leaves the existing previews unchanged", async t => {
  const { db, deliver, dispatch, sent } = await two(t);
  await deliver(message("bare", "make the footer green", 6));
  await dispatch();
  const rows = sent[2].interactive!.action.sections[0].rows;
  await deliver(tap("fresh", rows[2].id, 3, "list"), tap("late", rows[0].id, 3, "list"));
  assert.deepEqual(starts(db), ["paint the header blue", "green button", "make the footer green"]);
  assert.equal(db.prepare("SELECT 1 FROM jobs WHERE type='iterate'").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM wa_selections").get(), undefined);
});

test("a full request list keeps a row for new work within WhatsApp's ten-row limit", async t => {
  const { db, deliver, dispatch, sent, makePreview } = await setup(t);
  await deliver(...Array.from({ length: 9 }, (_, i) => message("n" + i, `NEW change ${i}`, 4)));
  for (let i = 0; i < 10; i++) {
    await workOnce(db, pilot, async () => ({ ...makePreview(i), number: 20 + i }));
    await dispatch();
  }
  await deliver(message("bare", "make the footer green", 6));
  await dispatch();
  const { action, body } = sent[10].interactive!;
  assert.equal(action.sections[0].rows.length, 10);
  assert.equal(action.sections[0].rows[9].title, "Start a new request");
  assert.match(body.text, /Send REQUESTS to browse/);
});
