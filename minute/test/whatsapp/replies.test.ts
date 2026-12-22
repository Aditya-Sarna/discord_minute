import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { selectRepoFiles, snippetFromRepo } from "../../src/ask.js";
import { LIMITS } from "../../src/limits.js";
import { rateLimitedMessage } from "../../src/rate-limit.js";
import { whatsappAdapter } from "../../src/whatsapp/adapter.js";
import { failureText } from "../../src/whatsapp/preview.js";
import { questionIn } from "../../src/whatsapp/question.js";
import { dispatchOne } from "../../src/whatsapp/transport.js";
import { answerOnce, recoverPreviewJobs, workOnce } from "../../src/whatsapp/worker.js";
import { message, time } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

const { owner, repo } = pilot.playground.github;
const link = `https://github.com/${owner}/${repo}`;

async function start(t: TestContext) {
  const s = await setup(t);
  const drain = async () => {
    for (let n = 0; n < 20 && s.db.prepare("SELECT 1 FROM wa_outbox WHERE state = 'pending'").get(); n++) await s.dispatch();
  };
  const decision = (id: string) => s.db.prepare("SELECT decision FROM wa_events WHERE wamid = ? AND kind = 'inbound'").get("wamid." + id)?.decision;
  const last = () => s.sent.at(-1)?.text?.body ?? "";
  /** Send one message and return only the replies it caused. */
  const say = async (...items: unknown[]) => {
    const from = s.sent.length;
    await s.deliver(...items);
    await drain();
    return s.sent.slice(from).map(item => item.text?.body ?? item.interactive?.body.text ?? item.image?.caption ?? "");
  };
  return { ...s, drain, decision, last, say };
}

async function preview(t: TestContext) {
  const s = await start(t);
  await workOnce(s.db, pilot, async () => s.makePreview(1));
  await s.drain();
  const image = s.sent.findIndex(item => item.image) + 1;
  return { ...s, image };
}

test("an edit sent during a build is declined out loud and works when sent again", async t => {
  const s = await preview(t);
  await s.deliver(reply("one", "darker", s.image));
  assert.match((await s.say(reply("two", "bigger", s.image)))[0], /Still working on that request\. Send this again/);
  assert.equal(s.decision("two"), "busy");
  await workOnce(s.db, pilot, async () => s.makePreview(2));
  await s.drain();
  await s.deliver(reply("three", "bigger", s.sent.length));
  assert.equal(s.decision("three"), "queued");
});

test("start, edit and tweak limits are explained", async t => {
  const s = await preview(t);
  s.db.prepare("UPDATE runs SET data = json_set(data, '$.iterationCount', ?)").run(LIMITS.iterations);
  assert.match((await s.say(reply("spent", "darker", s.image)))[0], /enough tweaks for this request/);
  for (let n = 0; n < LIMITS.jobsPerUserHour; n++) await s.deliver(message("new" + n, "NEW change the footer " + n, 9));
  const jobs = s.db.prepare("SELECT count(*) n FROM jobs").get()?.n;
  await s.drain();
  assert.deepEqual(await s.say(message("over", "NEW one more", 10)), [rateLimitedMessage()]);
  assert.equal(s.db.prepare("SELECT count(*) n FROM jobs").get()?.n, jobs);
});

test("explanations are themselves limited", async t => {
  const s = await start(t);
  const from = s.sent.length;
  for (let n = 0; n < LIMITS.iteratesPerUserHour + 5; n++) await s.say(message("help" + n, "help", 9));
  const sent = s.sent.slice(from).filter(item => /Tell me what to change/.test(item.text?.body ?? ""));
  assert.equal(sent.length, LIMITS.iteratesPerUserHour);
});

test("greetings and unusable files get help, while thanks, reactions and strangers get nothing", async t => {
  const s = await start(t);
  await s.drain();
  assert.match((await s.say(message("hi", "hello", 9)))[0], /Tell me what to change.*REQUESTS.*ASK.*STOP/);
  const video = { ...message("clip", "", 9), type: "video", text: undefined, video: { id: "1" } };
  assert.match((await s.say(video))[0], /can’t use that here/);
  assert.deepEqual(await s.say(message("ta", "thanks!", 9), message("emoji", "👍", 9)), []);
  assert.deepEqual(await s.say({ ...message("react", "", 9), type: "reaction", text: undefined, reaction: { emoji: "👍" } }), []);
  assert.deepEqual(await s.say(message("who", "hello", 9, "US.777")), []);
  await s.deliver(message("off", "STOP", 10));
  await s.drain();
  assert.deepEqual(await s.say(message("after", "hello", 11)), []);
});

test("asking for previews or approving with none ready is answered", async t => {
  const s = await start(t);
  await s.drain();
  assert.match((await s.say(message("list", "REQUESTS", 9)))[0], /no previews to show/);
  assert.match((await s.say(message("ok", "APPROVE", 9)))[0], /no preview ready for that yet/);
});

test("a refused request passes on the reason and a failed one never leaks details", async t => {
  const s = await start(t);
  await workOnce(s.db, pilot, async () => ({ refused: "That touches payments, so engineering needs to do it." }));
  await s.drain();
  assert.match(s.last(), /^That touches payments, so engineering needs to do it\. Send a short description/);
  assert.equal(s.db.prepare("SELECT status FROM runs").get()?.status, "refused");
  await s.deliver(message("again", "NEW blue footer", 9));
  await workOnce(s.db, pilot, async () => { throw new Error("401 token ghp_secret at C:\\private"); });
  await s.drain();
  assert.match(s.last(), /couldn’t prepare this preview/);
  assert.doesNotMatch(JSON.stringify(s.sent), /ghp_secret|private/);
  assert.match(failureText(new Error("Couldn't match this request to a file in the playground.")), /more specific/);
  assert.match(failureText(new Error("The agent produced no allowed edits.")), /more specific/);
  assert.match(failureText(new Error("Incomplete preview")), /didn’t publish/);
});

test("a restart retries the build, then says so after the last attempt", async t => {
  const s = await start(t);
  await s.drain();
  for (let n = 1; n <= 2; n++) {
    s.db.prepare("UPDATE jobs SET status = 'running', attempts = ?").run(n);
    recoverPreviewJobs(s.db, pilot.keys.encryption);
    assert.equal(s.db.prepare("SELECT status FROM jobs").get()?.status, "queued");
  }
  s.db.exec("UPDATE jobs SET status = 'running', attempts = 3");
  recoverPreviewJobs(s.db, pilot.keys.encryption);
  await s.drain();
  assert.match(s.last(), /interrupted and couldn’t finish/);
  assert.equal(s.db.prepare("SELECT active_job_id FROM wa_runs").get()?.active_job_id, null);
});

test("an uncertain preview send is never repeated alone, but RESEND brings it back", async t => {
  const s = await start(t);
  await workOnce(s.db, pilot, async () => s.makePreview(1));
  while (!s.db.prepare("SELECT 1 FROM wa_outbox WHERE state = 'unknown'").get()) {
    await dispatchOne(s.db, pilot, { ...s.graph, send: async (...args) =>
      args[2] ? { state: "unknown" as const } : s.graph.send(...args) });
  }
  await s.drain();
  assert.equal(s.sent.some(item => item.image), false);
  assert.match(s.last(), /not sure preview 1 reached you/);
  await s.deliver(reply("see", "RESEND", s.sent.length));
  await s.drain();
  assert.match(s.sent.at(-1)!.image!.caption, /Preview 1/);
});

test("questions follow Slack's rule, or the word ASK, and stay on the granted repository", () => {
  const ask = (text: string) => questionIn(text, pilot.playground);
  assert.deepEqual(ask(`how does the header work? ${link}`)?.allowed, true);
  assert.equal(ask("ASK where is the header?")?.text, "where is the header?");
  assert.equal(ask("Ask the repo: how is it built?")?.text, "how is it built?");
  assert.equal(ask("explain https://github.com/someone/else")?.allowed, false);
  assert.equal(ask("ASK about https://github.com/someone/else")?.allowed, false);
  for (const text of ["make the header blue", "is it ready?", "ask visitors for their email in the footer",
    "Ask visitors to subscribe", `make the header blue on ${link}`]) assert.equal(ask(text), undefined, text);
});

test("ASK cannot bypass quote verification or follow a failed answer", async t => {
  const s = await start(t);
  await s.drain();
  await s.deliver(reply("unknown", "ASK where is the header?", 999));
  assert.equal(s.decision("unknown"), "unknown_quote");
  await s.deliver(message("q", "ASK where is the header?", 9));
  await answerOnce(s.db, pilot, async () => "In the layout.");
  await s.drain();
  assert.equal(s.db.prepare("UPDATE wa_outbox SET delivery = 'failed' WHERE effect_key GLOB 'answer/*'").run().changes, 1);
  await s.deliver(reply("failed", "and the footer?", s.sent.length));
  assert.equal(s.decision("failed"), "unknown_quote");
  assert.equal(s.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
});

test("a question is answered beside a build, never edited, and replies to it ask more", async t => {
  const s = await start(t);
  await s.drain();
  await s.deliver(message("q", "ASK how does the header work?", 9));
  assert.equal(s.decision("q"), "queued");
  const seen: string[] = [];
  const answer = (text: string) => async (_pilot: unknown, question: string, guard: () => void) => {
    guard();
    seen.push(question);
    return text;
  };
  // The unfinished preview job is still queued and must not be claimed as a question.
  await answerOnce(s.db, pilot, answer("**What this is**\nA header. See `a ** b ** c`."));
  await answerOnce(s.db, pilot, answer("not used"));
  await s.drain();
  assert.deepEqual(seen, ["how does the header work?"]);
  assert.match(s.last(), /^\*What this is\*\nA header\. See `a \*\* b \*\* c`\./);
  assert.match(s.last(), /Reply to this message to ask more/);
  const quoted = s.sent.length;
  await s.deliver(reply("more", "and the footer?", quoted));
  await answerOnce(s.db, pilot, answer("The footer."));
  await s.drain();
  assert.deepEqual(seen[1], "and the footer?");
  assert.match((await s.say(reply("done", "looks good", quoted)))[0], /That’s it for this question/);
  assert.deepEqual(await s.say(reply("ta", "thanks", quoted)), []);
  // Questions publish nothing, and do not make a later edit ambiguous.
  assert.equal(s.db.prepare("SELECT count(*) n FROM wa_revisions").get()?.n, 0);
  await workOnce(s.db, pilot, async () => s.makePreview(1));
  await s.drain();
  const later = Math.ceil(Date.now() / 1000) - time + 1;
  await s.deliver(message("open", "ASK what is slow?", later), message("edit", "darker", later + 1));
  assert.equal(s.db.prepare("SELECT count(*) n FROM jobs WHERE type = 'iterate'").get()?.n, 1);
});

test("other repositories, failed answers and withdrawn access are handled safely", async t => {
  const s = await start(t);
  await s.drain();
  const jobs = s.db.prepare("SELECT count(*) n FROM jobs").get()?.n;
  assert.match((await s.say(message("other", "explain https://github.com/someone/else", 9)))[0], /only answer questions about this project/);
  assert.equal(s.db.prepare("SELECT count(*) n FROM jobs").get()?.n, jobs);
  await s.deliver(message("q", "ASK how is it built?", 9));
  await answerOnce(s.db, pilot, async () => { throw new Error("ghp_secret"); });
  await s.drain();
  assert.match(s.last(), /couldn’t answer that\. Try a tighter question/);
  assert.doesNotMatch(JSON.stringify(s.sent), /ghp_secret/);
  await s.deliver(message("q2", "ASK what runs first?", 9));
  const count = s.sent.length;
  await answerOnce(s.db, pilot, async () => {
    s.db.prepare("UPDATE wa_grants SET revoked_ms = ?").run(Date.now());
    return "private answer";
  });
  await s.drain();
  assert.doesNotMatch(JSON.stringify(s.sent.slice(count)), /private answer/);
});

test("long answers split and code keeps its asterisks", async t => {
  const s = await start(t);
  const chat = whatsappAdapter(s.db, pilot.keys.encryption, { runId: s.runId, grantId: s.grantId, effectKey: "x" });
  await s.drain();
  const from = s.sent.length;
  await chat.postAnswer("**app.py**\n```\ndef f(**a, **b)\n```\n\n" + "word ".repeat(900));
  await s.drain();
  const parts = s.sent.slice(from).map(item => item.text!.body);
  assert.equal(parts.length, 2);
  assert.match(parts[0], /^\*app\.py\*\n```\ndef f\(\*\*a, \*\*b\)\n```/);
});

test("repository questions never follow a link out of the clone", t => {
  const base = mkdtempSync(join(tmpdir(), "minute-ask-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const clone = join(base, "clone");
  mkdirSync(clone);
  mkdirSync(join(base, "outside"));
  writeFileSync(join(base, "outside", "secret.md"), "host secret");
  writeFileSync(join(clone, "readme.md"), "hello");
  // A junction needs no special rights on Windows and is a plain symlink elsewhere.
  symlinkSync(join(base, "outside"), join(clone, "docs"), "junction");
  assert.equal(snippetFromRepo(clone, "secret.md"), undefined);
  assert.deepEqual(selectRepoFiles(clone, "show the secret", "docs/secret.md").map(file => file.path), ["readme.md"]);
});
