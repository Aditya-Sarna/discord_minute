import { Octokit } from "@octokit/rest";
import type { Pilot } from "./access.js";

export async function checkRepository(owner: string, repo: string, expectedId: string) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const github = new Octokit({
    auth: token,
    request: {
      fetch: (url: string, init: RequestInit) => fetch(url, {
        ...init, signal: AbortSignal.timeout(15_000), redirect: "error",
      }),
    },
  });
  const repository = await github.repos.get({ owner, repo }).catch(() => undefined);
  if (String(repository?.data.id) !== expectedId) {
    throw new Error("Could not verify the playground's pinned GitHub repository ID");
  }
  return github;
}

/** GitHub owns engineering review and merge. Minute only records a commit-specific comment. */
export async function handoffRepository(pilot: Pilot, number: number) {
  const { owner, repo } = pilot.playground.github;
  const github = await checkRepository(owner, repo, pilot.repoId);
  const pr = { owner, repo, pull_number: number };
  return {
    async head() {
      const { data } = await github.pulls.get(pr);
      if (data.state !== "closed" && (data.state !== "open" || data.merged)) {
        throw new Error("Unrecognized GitHub pull request state");
      }
      return {
        node: data.node_id, number: data.number, open: data.state === "open",
        draft: data.draft, sha: data.head.sha, branch: data.head.ref, base: data.base.ref,
        repoId: String(data.head.repo?.id), baseRepoId: String(data.base.repo.id),
      };
    },
    async hasReview(sha: string, body: string) {
      for await (const page of github.paginate.iterator(github.pulls.listReviews, { ...pr, per_page: 100 })) {
        if (page.data.some(review => review.state === "COMMENTED" && review.commit_id === sha && review.body === body)) {
          return true;
        }
      }
      return false;
    },
    async comment(sha: string, body: string) {
      await github.pulls.createReview({ ...pr, event: "COMMENT", commit_id: sha, body });
    },
    async markReady(node: string) {
      await github.graphql(`mutation Ready($id: ID!) {
        markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id } }
      }`, { id: node });
    },
  };
}
