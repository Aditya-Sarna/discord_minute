import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { reloadConfig } from "../src/config.js";
import { closeDb, resetDbForTests } from "../src/db.js";
import { workspaceDir } from "../src/git.js";
import { iterateRun } from "../src/protocol.js";
import { claimRun, getRun, newRunId, saveRun } from "../src/store.js";
import type { ChatAdapter } from "../src/surfaces/types.js";
import type { Run, RunStatus } from "../src/types.js";

const root = mkdtempSync(join(tmpdir(), "minute-undo-"));
const realFetch = globalThis.fetch;
const oldEnv = { ...process.env };
// Keep the developer's own git settings, such as commit signing and hooks, out of these repositories.
const gitEnv = {
  ...Object.fromEntries(Object.entries(oldEnv).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
};
let onPrUpdate: (request: { url: string; method?: string; body: string }) => number = () => 200;

before(() => {
  process.env.MINUTE_DATA_DIR = join(root, "data");
  process.env.MINUTE_CONFIG = join(root, "minute.config.yaml");
  process.env.GITHUB_TOKEN = "test-token";
  writeFileSync(
    process.env.MINUTE_CONFIG,
    "minute:\n  playgrounds:\n    - id: web\n      slackChannelIds: [C1]\n      github: { owner: o, repo: r, defaultBranch: main }\n",
  );
  reloadConfig();
  resetDbForTests(join(root, "minute.sqlite"));
  globalThis.fetch = async (url, init) => {
    const status = onPrUpdate({ url: String(url), method: init?.method, body: String(init?.body) });
    return new Response("{}", { status, headers: { "content-type": "application/json" } });
  };
});

after(() => {
  globalThis.fetch = realFetch;
  process.env = oldEnv;
  closeDb();
});

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false"];
  return execFileSync("git", [...identity, ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function commit(dir: string, message: string) {
  appendFileSync(join(dir, "page.html"), `${message}\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-m", message);
}

/**
 * A run with `versions` commits on its pull request, cloned the way ensureWorkspace does it.
 * `recloned` is a workspace that was lost and cloned again after the default branch moved on.
 */
function setup(versions: number, { status = "proof", recloned = false }: { status?: RunStatus; recloned?: boolean } = {}) {
  onPrUpdate = () => 200;
  const run: Run = saveRun({
    id: newRunId(),
    surface: "slack",
    channelId: "C1",
    threadId: "T1",
    parentMessageId: "T1",
    requesterId: "U1",
    requesterName: "Priya",
    playgroundId: "web",
    request: "green",
    status,
    branch: "",
    prNumber: 7,
    lastSummary: `v${versions}`,
    iterationCount: versions - 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  run.branch = run.id;
  saveRun(run);

  const remote = mkdtempSync(join(root, "remote-"));
  const url = pathToFileURL(remote).href;
  const main = mkdtempSync(join(root, "main-"));
  const dir = workspaceDir(run.id);
  git(remote, "init", "--bare", "-b", "main");
  git(main, "clone", url, ".");
  git(main, "checkout", "-B", "main");
  commit(main, "first page");
  // An earlier Minute pull request that was merged. It must never count as a version of this run.
  commit(main, "minute: merged earlier");
  git(main, "push", "origin", "main");
  const clone = (to: string) => git(root, "clone", "--branch", "main", "--single-branch", "--depth", "1", url, to);
  const author = recloned ? join(main, "..", `${run.id}-first`) : dir;
  clone(author);
  git(author, "checkout", "-b", run.branch);
  for (let i = 1; i <= versions; i++) {
    commit(author, `minute: v${i}`);
    git(author, "push", "origin", run.branch, "--set-upstream");
  }
  if (recloned) {
    commit(main, "minute: merged later");
    git(main, "push", "origin", "main");
    clone(dir);
    git(dir, "fetch", "origin", `refs/heads/${run.branch}:refs/remotes/origin/${run.branch}`, "--depth", "2");
    git(dir, "checkout", "-B", run.branch, `origin/${run.branch}`);
  }
  // On Windows the code under test still reads the developer's own git settings.
  git(dir, "config", "core.hooksPath", join(root, "no-hooks"));

  const said: string[] = [];
  const proofs: string[] = [];
  const chat: ChatAdapter = {
    mention: (id) => id,
    postOrUpdateStatus: async () => "status-1",
    postRefuse: async (text) => void said.push(text),
    postAnswer: async () => {},
    postProof: async (proof) => `proof-${proofs.push(proof.caption)}`,
    postHandoff: async () => {},
    postExit: async () => {},
    disableProofButtons: async () => {},
    stampSignedOff: async () => {},
    lockThread: async () => {},
    askWithChips: async () => {},
    setTyping: async () => {},
  };
  return {
    run, chat, said, proofs, dir,
    undo: () => iterateRun({ run, text: "undo that", chat }),
    onGithub: () => git(remote, "log", "-1", "--format=%s", run.branch),
    inWorkspace: () => git(dir, "log", "-1", "--format=%s"),
    status: () => getRun(run.id)?.status,
    pushByHand: () => {
      git(main, "fetch", "origin", run.branch);
      git(main, "checkout", "-B", "fix", "FETCH_HEAD");
      commit(main, "fix typo by hand");
      git(main, "push", "origin", `fix:${run.branch}`);
    },
    /** Another Minute pull request is merged, then this one is rebased onto it. */
    rebase: () => {
      commit(main, "minute: merged later");
      git(main, "push", "origin", "main");
      git(main, "checkout", "-B", "rebased");
      for (let i = 1; i <= versions; i++) commit(main, `minute: v${i}`);
      git(main, "push", "--force", "origin", `rebased:${run.branch}`);
    },
    rejectForcePush: (on: boolean) => git(remote, "config", "receive.denyNonFastForwards", String(on)),
  };
}

test("undo puts the pull request back one version", async () => {
  const t = setup(3);
  const updates: Parameters<typeof onPrUpdate>[0][] = [];
  onPrUpdate = (request) => (updates.push(request), 200);
  await t.undo();
  assert.equal(t.onGithub(), "minute: v2");
  assert.equal(t.inWorkspace(), "minute: v2");
  assert.equal(t.status(), "proof");
  assert.deepEqual(t.proofs, ["Undid the last tweak"]);
  assert.deepEqual(t.said, []);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.method, "PATCH");
  assert.match(updates[0]!.url, /\/repos\/o\/r\/pulls\/7$/);
  assert.equal(JSON.parse(updates[0]!.body).title, "minute: undid last tweak");
  const saved = getRun(t.run.id)!;
  assert.match(saved.lastDiff!, /minute: v2/);
  assert.doesNotMatch(saved.lastDiff!, /minute: v3/);
  assert.equal(saved.lastProofMessageId, "proof-1");
});

test("undo keeps the first version", async () => {
  const t = setup(2);
  await t.undo();
  assert.equal(t.onGithub(), "minute: v1");
  await t.undo();
  assert.equal(t.onGithub(), "minute: v1");
  assert.equal(t.inWorkspace(), "minute: v1");
  assert.equal(t.status(), "proof");
  assert.deepEqual(t.said, ["Nothing to undo — this is the first version."]);
});

test("undo keeps the first version in a new clone after the default branch moved on", async () => {
  for (const versions of [1, 3]) {
    const t = setup(versions, { recloned: true });
    for (let left = versions - 1; left >= 0; left--) {
      await t.undo();
      assert.equal(t.onGithub(), `minute: v${Math.max(left, 1)}`);
    }
    assert.deepEqual(t.said, ["Nothing to undo — this is the first version."]);
  }
});

test("undo keeps the first version after the branch is rebased onto another Minute commit", async () => {
  const t = setup(2);
  t.rebase();
  await t.undo();
  assert.equal(t.onGithub(), "minute: v1");
  await t.undo();
  assert.equal(t.onGithub(), "minute: v1");
  assert.deepEqual(t.said, ["Nothing to undo — this is the first version."]);
});

test("nothing to undo still drops a tweak that failed to push", async () => {
  const t = setup(1);
  commit(t.dir, "minute: failed tweak");
  await t.undo();
  assert.equal(t.onGithub(), "minute: v1");
  assert.equal(t.inWorkspace(), "minute: v1");
  assert.deepEqual(t.said, ["Nothing to undo — this is the first version."]);
});

test("a failed undo changes nothing, however often it is tried", async () => {
  const t = setup(4);
  t.rejectForcePush(true);
  for (let i = 1; i <= 3; i++) {
    await t.undo();
    assert.equal(t.onGithub(), "minute: v4");
    assert.equal(t.inWorkspace(), "minute: v4");
    assert.equal(t.status(), "proof");
    assert.equal(t.said.length, i);
    assert.match(t.said[i - 1]!, /^Couldn’t undo that: /);
  }
  assert.equal(getRun(t.run.id)?.lastSummary, "v4");
  // The current version's photos live here. A failed undo must not take new ones over them.
  assert.equal(existsSync(join(root, "data", "proof", t.run.id)), false);
  t.rejectForcePush(false);
  await t.undo();
  assert.equal(t.onGithub(), "minute: v3");
});

test("an undo interrupted before the push resumes without removing another version", async () => {
  const t = setup(3, { status: "working" });
  git(t.dir, "reset", "--hard", "HEAD~1");
  await t.undo();
  assert.equal(t.onGithub(), "minute: v2");
  assert.equal(t.inWorkspace(), "minute: v2");
  assert.equal(t.status(), "proof");
});

test("an undo interrupted after the push does not remove another version", async () => {
  for (const step of ["pull request update", "proof"]) {
    const t = setup(4);
    let interrupted: Run | undefined;
    const { postProof } = t.chat;
    onPrUpdate = () => {
      if (step !== "proof") interrupted ??= getRun(t.run.id);
      return 200;
    };
    t.chat.postProof = (proof, run) => {
      interrupted ??= getRun(t.run.id);
      return postProof(proof, run);
    };
    await t.undo();
    assert.equal(t.onGithub(), "minute: v3");
    // Go back to what was saved at that step, which is what a restarted process finds.
    saveRun(interrupted!);
    await t.undo();
    assert.equal(t.onGithub(), "minute: v3", step);
    assert.equal(t.inWorkspace(), "minute: v3");
    assert.equal(t.status(), "proof");
    // The next real undo must still work.
    await t.undo();
    assert.equal(t.onGithub(), "minute: v2", step);
  }
});

test("undo is not repeated when a step after the push fails", async () => {
  const t = setup(3);
  const { postProof } = t.chat;
  onPrUpdate = () => 502;
  t.chat.postProof = async () => {
    throw new Error("slack is down");
  };
  // A rejected iterateRun would make the queue run the undo again.
  await t.undo();
  assert.equal(t.onGithub(), "minute: v2");
  assert.equal(t.status(), "proof");
  assert.equal(t.said.length, 1);
  assert.match(t.said[0]!, /^Undid the last tweak/);
  // The next real undo must still work.
  t.chat.postProof = postProof;
  await t.undo();
  assert.equal(t.onGithub(), "minute: v1");
});

test("trying again after a push that landed but reported failure does not remove another version", async () => {
  const t = setup(4);
  git(t.dir, "config", "remote.origin.receivepack", "sh -c 'git-receive-pack \"$0\"; exit 1'");
  await t.undo();
  assert.match(t.said[0]!, /^Couldn’t undo that: /);
  assert.equal(t.onGithub(), "minute: v3");
  git(t.dir, "config", "--unset", "remote.origin.receivepack");
  await t.undo();
  assert.equal(t.onGithub(), "minute: v3");
  assert.equal(t.inWorkspace(), "minute: v3");
  assert.deepEqual(t.proofs, ["Undid the last tweak"]);
});

test("two undos at once undo one version", async () => {
  const t = setup(4);
  await Promise.all([t.undo(), t.undo()]);
  assert.equal(t.onGithub(), "minute: v3");
  assert.equal(t.inWorkspace(), "minute: v3");
  assert.equal(t.status(), "proof");
  assert.deepEqual(t.proofs, ["Undid the last tweak"]);
  assert.deepEqual(t.said, []);
});

// A "show me mobile" sent just before the undo can finish during it.
test("an undo still reports back when another reply returns the run to proof first", { timeout: 60_000 }, async () => {
  const first = setup(1);
  const undo = first.undo();
  while (!getRun(first.run.id)!.workspaceDir) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(claimRun(first.run.id, "working", "proof"));
  await undo;
  assert.deepEqual(first.said, ["Nothing to undo — this is the first version."]);

  const t = setup(3);
  const { postProof } = t.chat;
  t.chat.postProof = (proof, run) => {
    saveRun({ ...getRun(t.run.id)!, status: "proof", lastSummary: "v3" });
    return postProof(proof, run);
  };
  await t.undo();
  assert.equal(getRun(t.run.id)!.lastSummary, "undid last tweak");
  assert.equal(getRun(t.run.id)!.undoTo, undefined);
});

// Slack and Discord claim the run themselves before they queue a typed reply.
test("a reply typed while the undo proof is being posted cannot claim the run", async () => {
  const t = setup(4);
  const { postProof } = t.chat;
  let claimedEarly: Run | undefined;
  t.chat.postProof = (proof, run) => {
    claimedEarly = claimRun(t.run.id, "proof", "working");
    return postProof(proof, run);
  };
  await t.undo();
  assert.equal(claimedEarly, undefined);
  assert.equal(t.status(), "proof");
  assert.equal(getRun(t.run.id)!.undoTo, undefined);
});

test("an undo typed while the last one is being refused still runs", async () => {
  for (const [versions, reason] of [[1, /^Nothing to undo/], [3, /^Couldn’t undo that/]] as const) {
    const t = setup(versions);
    t.rejectForcePush(true);
    let second: Promise<void> | undefined;
    t.chat.postRefuse = async (text) => {
      t.said.push(text);
      if (second) return;
      assert.ok(claimRun(t.run.id, "proof", "working"));
      second = t.undo();
      await second;
    };
    await t.undo();
    assert.equal(t.said.length, 2);
    assert.match(t.said[1]!, reason);
    assert.equal(t.status(), "proof");
  }
});

test("undo leaves a commit someone else pushed", async () => {
  const t = setup(3);
  t.pushByHand();
  await t.undo();
  assert.equal(t.onGithub(), "fix typo by hand");
  assert.equal(t.status(), "proof");
  assert.equal(t.proofs.length, 0);
  assert.match(t.said[0]!, /^Couldn’t undo that: /);
});

test("undo leaves a commit someone else pushes while it is running", async () => {
  const t = setup(3);
  t.chat.postOrUpdateStatus = async (text) => {
    if (text.startsWith("Taking a photo")) t.pushByHand();
    return "status-1";
  };
  await t.undo();
  assert.equal(t.onGithub(), "fix typo by hand");
  assert.equal(t.inWorkspace(), "minute: v3");
  assert.equal(t.status(), "proof");
  assert.equal(t.proofs.length, 0);
});

test("a failed undo does not reopen a cancelled run", async () => {
  const t = setup(3);
  t.chat.postOrUpdateStatus = async () => {
    saveRun({ ...getRun(t.run.id)!, status: "exited" });
    throw new Error("slack is down");
  };
  await t.undo();
  assert.equal(t.status(), "exited");
  assert.deepEqual(t.said, []);
});
