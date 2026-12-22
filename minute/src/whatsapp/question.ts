import { randomUUID } from "node:crypto";
import {
  answerRepoQuestion, inferRunKind, looksLikeWhereLive, parseGithubUrl, parseShowFileAsk, questionFromAsk,
  repoTreeSketch, selectRepoFiles, snippetFromRepo,
} from "../ask.js";
import { ensureAskWorkspace, pruneWorkspace } from "../git.js";
import type { Playground } from "../types.js";
import type { Pilot } from "./access.js";
import { checkRepository } from "./repository.js";

/** Slack opens a question from its menu or a GitHub link. ASK stands in for the menu here. */
export function questionIn(text: string, playground: Playground | undefined) {
  const asked = text.match(/^(?:ASK\s+|ask\s*:\s*|ask the repo\b[\s:,]*)([\s\S]+)$/)?.[1] ??
    text.match(/^Ask(?:\s*:\s*| the repo\b[\s:,]*)([\s\S]+)$/)?.[1];
  if (!asked && inferRunKind(text, playground) !== "ask") return;
  const link = parseGithubUrl(text);
  const github = playground?.github;
  // A grant covers one repository. Never read another one on the requester's behalf.
  const allowed = !link || (link.owner.toLowerCase() === github?.owner.toLowerCase() &&
    link.repo.toLowerCase() === github?.repo.toLowerCase());
  return { text: asked ?? text, allowed };
}

/** Read-only. This follows the Slack question flow on a disposable clone of the granted repository. */
export async function answerQuestion(pilot: Pilot, text: string, guard: () => void): Promise<string> {
  const { owner, repo, defaultBranch } = pilot.playground.github;
  await checkRepository(owner, repo, pilot.repoId);
  guard();
  const link = parseGithubUrl(text);
  const question = questionFromAsk(text);
  const directory = "wa-" + randomUUID();
  try {
    const root = await ensureAskWorkspace({ runId: directory, owner, repo, ref: link?.ref ?? defaultBranch, pr: link?.pr });
    guard();
    const path = parseShowFileAsk(question);
    if (path) return snippetFromRepo(root, path) ?? `I can’t see \`${path}\` in this project.`;
    if (looksLikeWhereLive(question)) {
      const [top] = selectRepoFiles(root, question, link?.path, 4);
      return top ? `**Where this would live**\n\`${top.path}\`` : "I couldn’t match a file for that change.";
    }
    return await answerRepoQuestion({
      question, repoLabel: `${owner}/${repo}`, tree: repoTreeSketch(root),
      files: selectRepoFiles(root, question, link?.path),
    });
  } finally {
    await pruneWorkspace(directory).catch(() => {});
  }
}
