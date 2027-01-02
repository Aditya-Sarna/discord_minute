import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { saveRun } from "../store.js";
import type { Run } from "../types.js";
import type { Pilot } from "./access.js";
import { queueContent } from "./adapter.js";
import { audit, endpointId, noIdentityHold, type Scope } from "./identity.js";
import { checkRepository } from "./repository.js";
import { immediate } from "./schema.js";

const callback = z.object({
  action: z.string(), repository: z.object({ id: z.number().int().safe() }),
  pull_request: z.object({
    number: z.number().int().positive(),
    head: z.object({ ref: z.string(), sha: z.string() }),
  }),
  review: z.object({ state: z.string() }).optional(),
});

const outcomes = {
  merged: "Engineering merged the change.",
  closed: "Engineering closed the pull request without merging it.",
  changes_requested: "Engineering requested changes. Please follow up with the team.",
};
type Outcome = keyof typeof outcomes;
type Target = {
  runId: string; version: number; revision: number; grantId: string; number: number;
  sha: string; approved: number; contact: string; member: string; data: string;
};

// The receipt only wakes a poll. The current GitHub state decides the result.
export function recordGithubCallback(db: DatabaseSync, scope: Scope, delivery: string, event: string, payload: unknown) {
  const parsed = callback.safeParse(payload);
  if (!parsed.success || String(parsed.data.repository.id) !== scope.repoId) return;
  const { action, pull_request: pr, review } = parsed.data;
  if (!(event === "pull_request" && action === "closed") &&
      !(event === "pull_request_review" && action === "submitted" && review?.state.toLowerCase() === "changes_requested")) return;
  immediate(db, () => {
    const receipt = db.prepare(`
      INSERT INTO wa_github_receipts(delivery, run_id, received_ms)
      SELECT ?, r.run_id, ? FROM wa_runs r
      JOIN wa_revisions v ON v.run_id = r.run_id AND v.revision = r.revision
      JOIN wa_grants g ON g.id = r.grant_id JOIN wa_bindings b ON b.id = g.binding_id
      WHERE r.repo_id = ? AND r.pr_number = ? AND r.run_id = ? AND v.commit_sha = ?
        AND b.endpoint_id = ? AND g.playground_id = ? AND r.closed_ms IS NULL
      ON CONFLICT(delivery) DO NOTHING RETURNING run_id
    `).get(delivery, Date.now(), scope.repoId, pr.number, pr.head.ref, pr.head.sha, scope.endpointId, scope.playgroundId);
    if (receipt) db.prepare("UPDATE wa_runs SET check_after_ms = 0 WHERE run_id = ?").run(receipt.run_id);
  });
}

function target(db: DatabaseSync, scope: Scope, runId?: string) {
  return db.prepare(`
    SELECT r.run_id AS runId, r.version, r.revision, r.grant_id AS grantId, r.pr_number AS number,
      v.commit_sha AS sha, a.approved_ms AS approved, b.contact_id AS contact, b.member_id AS member, s.data
    FROM wa_runs r JOIN runs s ON s.id = r.run_id
    JOIN wa_approvals a ON a.run_id = r.run_id AND a.revision = r.revision
    JOIN wa_revisions v ON v.run_id = a.run_id AND v.revision = a.revision
    JOIN wa_grants g ON g.id = r.grant_id JOIN wa_bindings b ON b.id = g.binding_id
    JOIN wa_members m ON m.id = b.member_id JOIN wa_endpoints e ON e.id = b.endpoint_id
    WHERE g.playground_id = ? AND e.id = ? AND r.repo_id = ? AND a.handoff = 'done'
      AND s.surface = 'whatsapp' AND s.status = 'handed_off' AND s.pr_number = r.pr_number
      AND s.thread_id = r.run_id AND s.playground_id = g.playground_id
      AND g.revoked_ms IS NULL AND b.revoked_ms IS NULL AND m.disabled_ms IS NULL AND e.disabled_ms IS NULL
      AND ${noIdentityHold}
      AND r.active_job_id IS NULL AND r.closed_ms IS NULL
      AND ((? IS NULL AND r.check_after_ms <= ?) OR r.run_id = ?)
    ORDER BY r.check_after_ms, r.run_id LIMIT 1
  `).get(scope.playgroundId, scope.endpointId, scope.repoId, runId ?? null, Date.now(), runId ?? null) as Target | undefined;
}

async function githubOutcome(pilot: Pilot, item: Target): Promise<Outcome | undefined> {
  const { owner, repo, defaultBranch } = pilot.playground.github;
  const github = await checkRepository(owner, repo, pilot.repoId);
  const params = { owner, repo, pull_number: item.number };
  const { data: pr } = await github.pulls.get(params);
  if (pr.number !== item.number || String(pr.base.repo.id) !== pilot.repoId || pr.base.ref !== defaultBranch ||
      String(pr.head.repo?.id) !== pilot.repoId || pr.head.ref !== item.runId || pr.head.sha !== item.sha) return;
  if (pr.state === "closed" && typeof pr.merged === "boolean") return pr.merged ? "merged" : "closed";
  if (pr.state !== "open" || pr.draft) return;
  const changes = new Set<number>();
  for await (const page of github.paginate.iterator(github.pulls.listReviews, { ...params, per_page: 100 })) {
    for (const review of page.data) {
      if (!review.user || review.commit_id !== item.sha || !review.submitted_at ||
          Date.parse(review.submitted_at) < Math.floor(item.approved / 1000) * 1000) continue;
      if (review.state === "CHANGES_REQUESTED") changes.add(review.user.id);
      if (review.state === "APPROVED" || review.state === "DISMISSED") changes.delete(review.user.id);
    }
  }
  if (changes.size) return "changes_requested";
}

function verifiedRun(item: Target, scope: Scope): Run | undefined {
  let run: Run | null;
  try {
    run = JSON.parse(item.data);
  } catch {
    return;
  }
  if (run?.surface === "whatsapp" && run.kind === "tweak" && run.id === item.runId &&
      run.branch === run.id && run.threadId === run.id && run.requesterId === item.member &&
      run.channelId === item.contact && run.playgroundId === scope.playgroundId &&
      run.status === "handed_off" && run.prNumber === item.number) return run;
}

export async function checkOutcome(db: DatabaseSync, pilot: Pilot, inspect = githubOutcome) {
  const endpoint = endpointId(db, pilot.destination);
  if (!endpoint) return;
  const scope = { endpointId: endpoint, repoId: pilot.repoId, playgroundId: pilot.playground.id };
  const item = immediate(db, () => {
    const pending = target(db, scope);
    if (pending) db.prepare("UPDATE wa_runs SET check_after_ms = ? WHERE run_id = ?")
      .run(Date.now() + 120_000, pending.runId);
    return pending;
  });
  if (!item || !verifiedRun(item, scope)) return;
  const outcome = await inspect(pilot, item);
  if (!outcome) return;
  immediate(db, () => {
    const live = target(db, scope, item.runId);
    if (!live || live.version !== item.version || live.grantId !== item.grantId ||
        live.sha !== item.sha || live.number !== item.number || live.revision !== item.revision) return;
    const run = verifiedRun(live, scope);
    if (!run) return;
    const now = Date.now();
    db.prepare("INSERT INTO wa_outcomes(run_id, revision, outcome, recorded_ms) VALUES (?, ?, ?, ?)")
      .run(run.id, live.revision, outcome, now);
    db.prepare("UPDATE wa_runs SET closed_ms = ?, version = version + 1 WHERE run_id = ? AND version = ?")
      .run(now, run.id, live.version);
    saveRun({ ...run, status: "exited", exitReason: outcome }, db);
    db.prepare(`UPDATE wa_outbox SET state = 'suppressed', payload_ref = NULL, updated_ms = ?
      WHERE run_id = ? AND state = 'pending'`).run(now, run.id);
    queueContent(db, pilot.keys.encryption, {
      runId: run.id, grantId: live.grantId, revision: live.revision,
      effectKey: `outcome/${scope.repoId}/${live.number}/${outcome}`,
    }, { text: `#${live.number} · Preview ${live.revision}\n${outcomes[outcome]}` });
    audit(db, now, null, "outcome", run.id, "closed", outcome);
  });
}
