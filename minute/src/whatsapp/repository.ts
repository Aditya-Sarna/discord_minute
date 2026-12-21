import { Octokit } from "@octokit/rest";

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
