import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { WebClient } from "@slack/web-api";
import { parseButton } from "../src/buttons.js";
import { closeDb, getDb, resetDbForTests } from "../src/db.js";
import { LIMITS } from "../src/limits.js";
import { takeIterateToken, takeStartToken, rateLimitedMessage } from "../src/rate-limit.js";
import { saveRun, getRun, runByThread } from "../src/store.js";
import { slackAdapter } from "../src/surfaces/slack.js";
import { busyAck } from "../src/turns.js";
import { denyMessage } from "../src/access.js";
import { onAppMention, onSlackMessage } from "../src/slack-app.js";
import type { Run } from "../src/types.js";

// Config is cached by loadConfig(), so point it at the test fixture before the first call.
const gateRoot = mkdtempSync(join(tmpdir(), "minute-slack-gate-"));
const gateConfig = join(gateRoot, "minute.config.yaml");
writeFileSync(
  gateConfig,
  [
    "minute:",
    "  admins:",
    '    slackUserIds: ["UADMIN"]',
    "  requesters:",
    '    slackUserIds: ["UREQ"]',
    "  playgrounds:",
    "    - id: web",
    '      slackChannelIds: ["CWIRED"]',
    "      github: { owner: acme, repo: web, defaultBranch: main }",
    "",
  ].join("\n"),
);
process.env.MINUTE_CONFIG = gateConfig;
process.env.SLACK_BOT_TOKEN = "xoxb-test-token";

type SlackFile = {
  name?: string;
  mimetype?: string;
  url_private?: string;
  url_private_download?: string;
};

const THREAD = "1700000000.000001";
const REPLY_TS = "1700000000.000200";
const MENTION_TS = "1700000000.000300";
const CHANNEL = "CWIRED";

const FILES: SlackFile[] = [
  { name: "mock.png", mimetype: "image/png", url_private_download: "https://files.slack.com/private/mock.png" },
  { name: "spec.pdf", mimetype: "application/pdf", url_private: "https://files.slack.com/private/spec.pdf" },
];

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (statSync(full).isFile()) out.push(full);
  }
  return out;
}

function postErrCount(key: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ?")
    .get(key) as { n: number };
  return row.n;
}

function jobRows(): { type: string; payload: string }[] {
  return getDb().prepare("SELECT type, payload FROM jobs").all() as { type: string; payload: string }[];
}

function seedRun(overrides: Partial<Run> = {}): Run {
  const now = new Date().toISOString();
  return saveRun({
    id: "minute-run-1",
    surface: "slack",
    channelId: CHANNEL,
    threadId: THREAD,
    parentMessageId: THREAD,
    requesterId: "UREQ",
    requesterName: "Priya",
    playgroundId: "web",
    request: "make it green",
    status: "proof",
    branch: "minute-run-1",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

function fakeClient(posts: { channel?: string; thread_ts?: string; text?: string }[]) {
  return {
    chat: {
      postMessage: async (args: { channel?: string; thread_ts?: string; text?: string }) => {
        posts.push(args);
        return { ts: MENTION_TS };
      },
      update: async () => ({}),
      postEphemeral: async () => ({}),
    },
    users: {
      info: async () => ({ user: { profile: { display_name: "Priya" } } }),
    },
    files: {
      uploadV2: async () => ({ ok: true }),
    },
  } as unknown as WebClient;
}

function harness(t: TestContext, fetchImpl?: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(), "minute-slack-case-"));
  process.env.MINUTE_DATA_DIR = dir;
  resetDbForTests(join(dir, "minute.sqlite"));
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  const headers: unknown[] = [];
  let calls = 0;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    calls++;
    urls.push(String(args[0]));
    headers.push(args[1]?.headers);
    if (fetchImpl) return fetchImpl(...args);
    return new Response("file-bytes", { status: 200 });
  }) as typeof fetch;
  const posts: { channel?: string; thread_ts?: string; text?: string }[] = [];
  t.after(() => {
    globalThis.fetch = realFetch;
    closeDb();
  });
  return {
    dir,
    client: fakeClient(posts),
    posts,
    urls,
    headers,
    calls: () => calls,
    uploads: () => listFiles(join(dir, "uploads")),
  };
}

type SlackMessageEvent = {
  channel: string;
  ts: string;
  thread_ts?: string;
  user?: string;
  text?: string;
  subtype?: string;
  bot_id?: string;
  files?: SlackFile[];
};

function reply(overrides: Partial<SlackMessageEvent> = {}): SlackMessageEvent {
  return {
    channel: CHANNEL,
    ts: REPLY_TS,
    thread_ts: THREAD,
    user: "UREQ",
    text: "match this",
    files: FILES,
    ...overrides,
  };
}

test("slackAdapter uploads the photo and posts signed buttons", async () => {
  const shotDir = mkdtempSync(join(tmpdir(), "minute-slack-proof-"));
  const afterPath = join(shotDir, "after.png");
  writeFileSync(afterPath, "png");
  const uploads: { filename?: string; thread_ts?: string }[] = [];
  const messages: { text?: string; blocks?: { elements?: { value?: string; action_id?: string }[] }[] }[] = [];
  const client = {
    chat: {
      postMessage: async (args: { text?: string; blocks?: { elements?: { value?: string }[] }[] }) => {
        messages.push(args);
        return { ts: "1700000000.000100" };
      },
      update: async () => ({}),
    },
    files: {
      uploadV2: async (args: { filename?: string; thread_ts?: string }) => {
        uploads.push(args);
        return { ok: true };
      },
    },
  } as unknown as WebClient;

  const run: Run = {
    id: "minute-slack-proof",
    surface: "slack",
    channelId: "C123",
    threadId: "1700000000.000001",
    parentMessageId: "1700000000.000001",
    requesterId: "U123",
    requesterName: "Priya",
    playgroundId: "web",
    request: "green",
    status: "proof",
    branch: "b",
    prUrl: "https://github.com/acme/web/pull/4",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const adapter = slackAdapter(client, { channel: "C123", threadTs: run.threadId });
  const id = await adapter.postProof(
    { caption: "green header", route: "/", filesChanged: ["frontend/src/index.css"], afterPath },
    run,
  );
  assert.equal(id, "1700000000.000100");
  assert.equal(uploads[0]?.filename, "after.png");
  assert.equal(uploads[0]?.thread_ts, run.threadId);
  assert.equal(adapter.mention("U999"), "<@U999>");
  const actions = messages[0]?.blocks?.find((b) => "elements" in b);
  const signed = actions?.elements?.find((el) => el.value)?.value || "";
  assert.equal(parseButton(signed)?.action, "looks_good");
  assert.match(messages[0]?.text || "", /green header/);
});

test("thread reply does not download when there is no run", async (t) => {
  const h = harness(t);
  await onSlackMessage(h.client, reply());
  assert.equal(h.calls(), 0);
  assert.deepEqual(h.uploads(), []);
  assert.equal(h.posts.length, 0);
});

test("thread reply does not download for busy, classifying or finished runs", async (t) => {
  for (const status of ["working", "classifying", "exited", "handed_off", "refused"] as const) {
    await t.test(`status ${status}`, async (sub) => {
      const h = harness(sub);
      seedRun({ status });
      await onSlackMessage(h.client, reply());
      assert.equal(h.calls(), 0, `fetched for ${status}`);
      assert.deepEqual(h.uploads(), [], `stored a file for ${status}`);
      if (status === "working" || status === "classifying") {
        assert.equal(h.posts[0]?.text, busyAck());
      } else {
        assert.equal(h.posts.length, 0);
      }
    });
  }
});

test("thread reply does not download for a sender who is neither requester nor admin", async (t) => {
  const h = harness(t);
  seedRun();
  await onSlackMessage(h.client, reply({ user: "USTRANGER" }));
  assert.equal(h.calls(), 0);
  assert.deepEqual(h.uploads(), []);
  assert.equal(h.posts.length, 0);
});

test("thread reply does not download when the iterate rate limit is hit", async (t) => {
  const h = harness(t);
  seedRun();
  for (let i = 0; i < LIMITS.iteratesPerUserHour; i++) takeIterateToken("slack", "UREQ");
  await onSlackMessage(h.client, reply());
  assert.equal(h.calls(), 0);
  assert.deepEqual(h.uploads(), []);
  assert.equal(getRun("minute-run-1")?.status, "proof");
  assert.equal(h.posts[0]?.text, rateLimitedMessage());
});

test("thread reply does not download for handoff, cancel or undo turns", async (t) => {
  for (const text of ["looks good", "cancel", "undo that"]) {
    await t.test(`turn ${text}`, async (sub) => {
      const h = harness(sub);
      seedRun();
      await onSlackMessage(h.client, reply({ text }));
      assert.equal(h.calls(), 0, `fetched for ${text}`);
      assert.deepEqual(h.uploads(), [], `stored a file for ${text}`);
      assert.equal(jobRows().length, 1);
    });
  }
});

test("requester file turn downloads one file per usable attachment", async (t) => {
  const h = harness(t);
  seedRun();
  const files = [
    ...FILES,
    { name: "", url_private: "https://files.slack.com/private/unnamed" },
    { name: "no-url.png" },
  ];
  await onSlackMessage(h.client, reply({ files }));
  assert.equal(h.calls(), 2);
  assert.deepEqual(h.urls, FILES.map((f) => f.url_private_download || f.url_private));
  assert.deepEqual(h.headers[0], { Authorization: "Bearer xoxb-test-token" });
  assert.equal(h.uploads().length, 2);
  assert.equal(getRun("minute-run-1")?.status, "working");
  const jobs = jobRows();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.type, "iterate");
  assert.equal((JSON.parse(jobs[0]?.payload || "{}") as { attachments?: unknown[] }).attachments?.length, 2);
});

test("admin who is not the requester downloads files but does not start an iteration", async (t) => {
  const h = harness(t);
  seedRun();
  await onSlackMessage(h.client, reply({ user: "UADMIN" }));
  assert.equal(h.calls(), 2);
  assert.equal(h.uploads().length, 2);
  assert.equal(getRun("minute-run-1")?.status, "proof");
  assert.equal(jobRows().length, 0);
  assert.equal(postErrCount("iterate:slack:UADMIN"), 0);
});

test("failed download returns the run from working to proof and tells the thread", async (t) => {
  const h = harness(t, (async () => new Response("nope", { status: 500 })) as typeof fetch);
  seedRun();
  await onSlackMessage(h.client, reply());
  assert.ok(h.calls() >= 1);
  assert.deepEqual(h.uploads(), []);
  assert.equal(getRun("minute-run-1")?.status, "proof");
  assert.equal(jobRows().length, 0);
  assert.match(h.posts[0]?.text || "", /download/i);
});

test("app_mention from a non-requester does not download", async (t) => {
  const h = harness(t);
  await onAppMention(h.client, {
    ts: MENTION_TS,
    channel: CHANNEL,
    user: "USTRANGER",
    text: "<@UBOT> make it green",
    files: FILES,
  });
  assert.equal(h.calls(), 0);
  assert.deepEqual(h.uploads(), []);
  assert.equal(h.posts[0]?.text, denyMessage());
});

test("app_mention when rate limited does not download", async (t) => {
  const h = harness(t);
  for (let i = 0; i < LIMITS.jobsPerUserHour; i++) takeStartToken("slack", "UREQ");
  await onAppMention(h.client, {
    ts: MENTION_TS,
    channel: CHANNEL,
    user: "UREQ",
    text: "<@UBOT> make it green",
    files: FILES,
  });
  assert.equal(h.calls(), 0);
  assert.deepEqual(h.uploads(), []);
  assert.equal(h.posts[0]?.text, rateLimitedMessage());
  assert.equal(postErrCount("start:slack:UREQ"), LIMITS.jobsPerUserHour);
});

test("app_mention in an unwired channel does not download", async (t) => {
  const h = harness(t);
  await onAppMention(h.client, {
    ts: MENTION_TS,
    channel: "CUNWIRED",
    user: "UREQ",
    text: "<@UBOT> make it green",
    files: FILES,
  });
  assert.equal(h.calls(), 0);
  assert.deepEqual(h.uploads(), []);
  assert.match(h.posts[0]?.text || "", /wired/i);
});

test("allowed app_mention downloads one file per usable attachment with one start token", async (t) => {
  const h = harness(t);
  await onAppMention(h.client, {
    ts: MENTION_TS,
    channel: CHANNEL,
    user: "UREQ",
    text: "<@UBOT> make it green",
    files: [...FILES, { name: "", url_private: "https://files.slack.com/private/unnamed" }],
  });
  assert.equal(h.calls(), 2);
  assert.equal(h.uploads().length, 2);
  assert.equal(postErrCount("start:slack:UREQ"), 1);
  const run = runByThread("slack", MENTION_TS);
  assert.equal(run?.requesterId, "UREQ");
  assert.equal(run?.pendingAttachments?.length, 2);
});
