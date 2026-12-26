import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import { applySmallestChange } from "../agent.js";
import { classifyRequest } from "../classify.js";
import { ensureWorkspace, pruneWorkspace, pushBranch } from "../git.js";
import { LIMITS } from "../limits.js";
import { isAllowedPath } from "../paths.js";
import { captureAfter, previewDir } from "../preview.js";
import { parseUndo, type LastVisualOp } from "../simple-edit.js";
import type { Playground, Proof, Run } from "../types.js";
import type { Pilot } from "./access.js";
import { proofKey, readProof } from "./proof.js";
import { checkRepository } from "./repository.js";

export type PreviewInput = {
  pilot: Pilot; run: Run; text: string; previousSha?: string; guard: () => void;
  checkpoint: (candidate: Candidate) => void;
};
export type Preview = {
  proof: Proof; key: string; sha: string; number: number; url: string; lastOp?: Run["lastVisualOp"];
};

export type Refusal = { refused: string };
export type Candidate = Omit<Preview, "number" | "url">;

const revertMessage = "minute: revert previous preview";
export class NothingToUndo extends Error {}

/** Say what went wrong in fixed words. Raw errors can hold private paths or provider data. */
export function failureText(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (error instanceof NothingToUndo) return "There’s nothing left to undo.";
  if (/no allowed edits|match this request to a file|^No edits|Invalid edit scope|Search not/i.test(message)) {
    return "I couldn’t find a small change that does that. Try a more specific request.";
  }
  if (message === "Incomplete preview") return "I couldn’t start the app to take a photo, so I didn’t publish the change.";
  if (/timeout/i.test(message)) return "That took too long, so I stopped without publishing anything.";
  return "I couldn’t prepare this preview.";
}

/** Undo the newest edit that is still in effect. Each published revision is exactly one commit. */
export async function undoLastEdit(git: SimpleGit, revisions: number) {
  let undone = 0;
  // Stop at this request's first commit. Merged Minute commits on the default branch look the same.
  for (const commit of (await git.log({ maxCount: revisions })).all) {
    if (commit.message === revertMessage) undone++;
    else if (undone) undone--;
    else return void await git.raw(["revert", "--no-commit", commit.hash]);
  }
  throw new NothingToUndo("Nothing left to undo");
}

/** Both installation and capture run playground code. Pass only the host settings they need. */
export function capturePrivatePreview(directory: string, playground: Playground, root: string, route: string) {
  const cwd = relative(realpathSync(root), realpathSync(previewDir(root, playground)));
  if (isAbsolute(cwd) || cwd === ".." || cwd.startsWith(".." + sep)) throw new Error("Preview outside WhatsApp workspace");
  const childEnv: NodeJS.ProcessEnv = {};
  const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
    "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL", "TZ"]);
  for (const [key, value] of Object.entries(process.env)) {
    if (allowed.has(key.toUpperCase())) childEnv[key] = value;
  }
  return captureAfter({ runId: directory, playground, workspaceDir: root, route, childEnv });
}

/** Read-only recovery. A branch without a matching draft requires operator review. */
export async function publishedPreview(pilot: Pilot, run: Run, candidate: Candidate,
  github?: Awaited<ReturnType<typeof checkRepository>>): Promise<Preview> {
  const { owner, repo, defaultBranch } = pilot.playground.github;
  const client = github ?? await checkRepository(owner, repo, pilot.repoId);
  const pulls = run.prNumber
    ? [(await client.pulls.get({ owner, repo, pull_number: run.prNumber })).data]
    : (await client.pulls.list({
        owner, repo, state: "open", head: owner + ":" + run.id, base: defaultBranch, per_page: 2,
      })).data;
  const pr = pulls[0];
  if (pulls.length !== 1 || pr.state !== "open" || !pr.draft || !pr.number || !pr.html_url ||
      (run.prNumber && pr.number !== run.prNumber) || pr.head.ref !== run.id || run.branch !== run.id ||
      pr.head.sha !== candidate.sha || pr.base.ref !== defaultBranch ||
      String(pr.head.repo?.id) !== pilot.repoId || String(pr.base.repo?.id) !== pilot.repoId) {
    throw new Error("Could not verify published draft");
  }
  readProof(candidate.key, "desktop");
  readProof(candidate.key, "mobile");
  return { ...candidate, number: pr.number, url: pr.html_url };
}

export async function buildPreview({ pilot, run, text, previousSha, guard, checkpoint }: PreviewInput): Promise<Preview | Refusal | undefined> {
  const { playground, repoId } = pilot;
  const { owner, repo, defaultBranch } = playground.github;
  if (run.branch !== run.id || !/^minute-[a-f0-9-]{36}$/.test(run.id) || run.branch === defaultBranch ||
      Boolean(run.prNumber) !== Boolean(previousSha)) throw new Error("Invalid WhatsApp branch");
  const undo = previousSha && parseUndo(text);
  const gate = undo ? { ok: true as const, route: playground.preview.defaultRoute } :
    await classifyRequest(previousSha ? `Prior change: ${run.lastSummary}\nRequested revision: ${text}` : text, playground);
  if (!gate.ok) return { refused: gate.reason };
  guard();
  const github = await checkRepository(owner, repo, repoId);
  async function checkHead() {
    if (!run.prNumber) return;
    const { data } = await github.pulls.get({ owner, repo, pull_number: run.prNumber });
    if (data.state !== "open" || !data.draft || data.number !== run.prNumber || String(data.base.repo?.id) !== repoId ||
        data.head.ref !== run.branch || data.head.sha !== previousSha ||
        String(data.head.repo?.id) !== repoId || data.base.ref !== defaultBranch) {
      throw new Error("WhatsApp preview head changed");
    }
  }
  await checkHead();
  const directory = "wa-" + randomUUID();
  try {
    guard();
    const root = await ensureWorkspace({ runId: directory, playground, branch: run.branch, createBranch: !previousSha,
      historyDepth: LIMITS.iterations + 1 });
    const git = simpleGit(root);
    if (previousSha && (await git.revparse(["HEAD"])).trim() !== previousSha) throw new Error("Stale checkout");
    guard();
    let result: Awaited<ReturnType<typeof applySmallestChange>>;
    if (undo) {
      await undoLastEdit(git, (run.iterationCount ?? 0) + 1);
      result = { files: (await git.status()).files.map(file => file.path), summary: "Undid the last edit" };
    } else {
      result = await applySmallestChange({
        root, playground, request: text, prior: previousSha ? run.request : undefined,
        lastOp: run.lastVisualOp as LastVisualOp | undefined,
      });
    }
    const files = (await git.status()).files.map(file => file.path);
    if (!files.length || files.length > LIMITS.maxEditFiles || files.some(path =>
        !isAllowedPath(path, playground.allow.paths) || !result.files.includes(path) || path.startsWith(".minute/"))) {
      throw new Error("Invalid edit scope");
    }
    const routes = playground.allow.routes;
    const route = [result.routeHint, gate.route, playground.preview.defaultRoute, "/"].find(path =>
      path && /^\/(?![\/\\])/.test(path) && (routes.length ? routes.includes(path) : path === (playground.preview.defaultRoute || "/")));
    if (!route) throw new Error("Invalid preview route");

    // Commit only the edit, before install or capture creates any files.
    await git.add(["--", ...files]);
    await git.commit(undo ? revertMessage : "minute: update playground preview");
    const sha = (await git.revparse(["HEAD"])).trim();
    guard();
    const capture = await capturePrivatePreview(directory, playground, root, route);
    if (!capture.path || !capture.phonePath || (await git.revparse(["HEAD"])).trim() !== sha ||
        (await git.diff(["HEAD", "--", ...files])).length) throw new Error("Incomplete preview");
    const key = proofKey(directory);
    guard();
    await checkHead();
    guard();
    const candidate = {
      key, sha, lastOp: result.lastOp,
      proof: { caption: result.summary, route, filesChanged: files },
    };
    checkpoint(candidate);
    await pushBranch(root, run.branch);
    guard();
    if (!run.prNumber) {
      await github.pulls.create({
        owner, repo, head: run.branch, base: defaultBranch, draft: true,
        title: "Minute playground change", body: "Visual sign-off applies only to the commit named in a Minute review. Engineering owns the merge.",
      });
      guard();
    }
    return await publishedPreview(pilot, run, candidate, github);
  } finally {
    await pruneWorkspace(directory).catch(() => {});
  }
}
