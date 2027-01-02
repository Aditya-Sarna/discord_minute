import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { saveRun } from "../store.js";
import { activeRecipient, type Pilot } from "./access.js";
import { whatsappAdapter } from "./adapter.js";
import { hasStopReview, onHold } from "./consent.js";
import { authorizeRun } from "./events.js";
import { audit, endpointId, noIdentityHold } from "./identity.js";
import { readProof } from "./proof.js";
import { handoffRepository } from "./repository.js";
import { immediate } from "./schema.js";

const intentSchema = z.object({
  revision: z.number().int().positive(), version: z.number().int().positive(),
  prNumber: z.number().int().positive(), sha: z.string().regex(/^[a-f0-9]{40}$/),
  phase: z.enum(["verify", "review", "ready"]),
});
type Intent = z.infer<typeof intentSchema>;
type Work = {
  id: string; runId: string; grantId: string; eventId: string; providerMs: number;
  payload: string; attempts: number; revision: number; proofKey: string;
};
type Outcome = "done" | "blocked" | "unknown";

export function recoverHandoffs(db: DatabaseSync) {
  // Preserve the original job ID and the checkpoint written before any GitHub mutation.
  db.prepare(`UPDATE jobs SET status = 'queued', available_at = ?
    WHERE type = 'handoff' AND status = 'running' AND EXISTS (
      SELECT 1 FROM wa_runs r WHERE r.active_job_id = jobs.id AND r.run_id = jobs.run_id
    )`).run(Date.now());
}

function pick(db: DatabaseSync, pilot: Pilot) {
  const endpoint = endpointId(db, pilot.destination);
  if (!endpoint || hasStopReview(db, endpoint)) return;
  return immediate(db, () => {
    const work = db.prepare(`
      SELECT j.id, j.run_id AS runId, j.payload, j.attempts, r.grant_id AS grantId,
        e.id AS eventId, e.provider_ms AS providerMs, a.revision, v.proof_key AS proofKey
      FROM jobs j JOIN wa_runs r ON r.active_job_id = j.id AND r.run_id = j.run_id
      JOIN wa_grants g ON g.id = r.grant_id JOIN wa_bindings b ON b.id = g.binding_id
      JOIN wa_events e ON e.job_id = j.id AND e.kind = 'inbound'
      JOIN wa_approvals a ON a.run_id = r.run_id AND a.event_id = e.id
      JOIN wa_revisions v ON v.run_id = a.run_id AND v.revision = a.revision
      WHERE j.status = 'queued' AND j.type = 'handoff' AND j.available_at <= ?
        AND e.endpoint_id = ? AND g.playground_id = ? AND r.repo_id = ? AND ${noIdentityHold}
      ORDER BY j.created_at, j.rowid LIMIT 1
    `).get(Date.now(), endpoint, pilot.playground.id, pilot.repoId) as Work | undefined;
    if (!work) return;
    db.prepare("UPDATE jobs SET status = 'running', attempts = attempts + 1 WHERE id = ?").run(work.id);
    return work;
  });
}

function authorized(db: DatabaseSync, pilot: Pilot, work: Work, intent: Intent) {
  const access = activeRecipient(db, pilot, work.grantId);
  if (!access || work.providerMs <= (access.requester.consentMs ?? 0)) return;
  const owner = authorizeRun(db, {
    ...access, lookupKey: pilot.keys.lookup, runId: work.runId, providerMs: work.providerMs,
  });
  if (!owner || owner.version !== intent.version || owner.revision !== intent.revision ||
      owner.activeJobId !== work.id || owner.run.status !== "working" || owner.run.prNumber !== intent.prNumber ||
      owner.run.branch !== work.runId || work.revision !== intent.revision) return;
  const valid = db.prepare(`
    SELECT 1 FROM wa_approvals a JOIN wa_revisions v ON v.run_id = a.run_id AND v.revision = a.revision
    JOIN wa_actions c ON c.used_event_id = a.event_id AND c.run_id = a.run_id AND c.revision = a.revision
    JOIN wa_outbox p ON p.id = c.source_id AND p.run_id = a.run_id AND p.revision = a.revision
    JOIN wa_outbox o ON o.id = c.outbox_id AND o.run_id = a.run_id AND o.revision = a.revision
    JOIN wa_events e ON e.id = a.event_id JOIN jobs j ON j.id = e.job_id
    WHERE a.event_id = ? AND a.run_id = ? AND a.revision = ? AND a.handoff = 'pending'
      AND j.id = ? AND j.status = 'running' AND j.attempts = ?
      AND c.action = 'approve' AND c.run_version = ? AND v.commit_sha = ? AND v.proof_key = ?
      AND o.grant_id = ? AND p.grant_id = o.grant_id AND o.endpoint_id = e.endpoint_id AND p.endpoint_id = e.endpoint_id
      AND o.state = 'accepted' AND p.state = 'accepted' AND p.mode = 'session'
      AND p.delivery IS NOT 'failed' AND o.delivery IS NOT 'failed'
  `).get(work.eventId, work.runId, intent.revision, work.id, work.attempts + 1, intent.version - 1,
    intent.sha, work.proofKey, work.grantId);
  if (valid) return owner.run;
}

function settle(db: DatabaseSync, pilot: Pilot, work: Work, intent: Intent | undefined, outcome: Outcome, closed: boolean) {
  const run = intent && authorized(db, pilot, work, intent);
  const endpoint = endpointId(db, pilot.destination);
  if (intent && !run && endpoint && onHold(db, endpoint, work.grantId)) {
    // Resume from the saved phase after review. A write already attempted is only read back.
    db.prepare("UPDATE jobs SET status = 'queued', attempts = ? WHERE id = ? AND status = 'running'").run(work.attempts, work.id);
    return;
  }
  if (!run && outcome === "done") outcome = "unknown";
  const changed = db.prepare(`UPDATE jobs SET status = ?, error = ?
    WHERE id = ? AND status = 'running' AND attempts = ?`)
    .run(outcome === "done" ? "done" : "failed", outcome === "done" ? null : "handoff_" + outcome, work.id, work.attempts + 1);
  if (!changed.changes) return;
  db.prepare("UPDATE wa_approvals SET handoff = ? WHERE event_id = ? AND handoff = 'pending'")
    .run(outcome, work.eventId);
  audit(db, Date.now(), run?.requesterId ?? null, "handoff", work.runId, outcome, "revision_" + work.revision);
  if (!run || !intent) {
    // Release this exact claim without notifying a stopped or revoked recipient.
    const released = db.prepare(`UPDATE wa_runs SET active_job_id = NULL, version = version + 1
      WHERE run_id = ? AND active_job_id = ? AND (closed_ms IS NOT NULL OR version = ?)
      RETURNING closed_ms`).get(work.runId, work.id, intent?.version ?? -1);
    if (released && released.closed_ms === null) {
      const now = new Date().toISOString();
      db.prepare(`UPDATE runs SET status = 'proof', updated_at = ?,
        data = json_set(data, '$.status', 'proof', '$.updatedAt', ?)
        WHERE id = ? AND surface = 'whatsapp' AND status = 'working' AND json_valid(data)`).run(now, now, work.runId);
    }
    return;
  }
  db.prepare(`UPDATE wa_runs SET active_job_id = NULL, version = version + 1
    WHERE run_id = ? AND active_job_id = ? AND version = ?`).run(work.runId, work.id, intent.version);
  run.status = outcome === "done" ? "handed_off" : "proof";
  saveRun(run, db);
  // A closed PR is already past the ready notification. The outcome poll will
  // verify the merged flag and send the appropriate terminal message.
  if (closed && outcome === "done") return;
  const chat = whatsappAdapter(db, pilot.keys.encryption, {
    grantId: work.grantId, runId: work.runId, revision: work.revision,
    // The same preview can be blocked more than once, and each attempt needs its own answer.
    effectKey: outcome === "done" ? String(work.revision) : work.eventId,
  });
  if (outcome === "done") {
    void chat.postHandoff(run, "");
  } else {
    const failed = `I couldn’t confirm the handoff of preview ${work.revision} for #${run.prNumber}.`;
    void chat.postRefuse(outcome === "blocked"
      ? `${failed} Nothing was sent to engineering. Reply APPROVE to the preview to try again. If this keeps happening, ask engineering to check the pull request.`
      : `${failed} Please ask engineering to check the pull request.`);
  }
}

export async function handoffOnce(db: DatabaseSync, pilot: Pilot, connect = handoffRepository) {
  const work = pick(db, pilot);
  if (!work) return;
  let intent: Intent | undefined;
  try {
    intent = intentSchema.safeParse(JSON.parse(work.payload)).data;
  } catch {
    // Malformed persisted input must not leave this job running across every restart.
  }
  const finish = (result: Outcome, closed = false) => immediate(db, () => settle(db, pilot, work, intent, result, closed));
  if (!intent) return finish("unknown");
  const uncertain = () => intent.phase === "verify" ? "blocked" : "unknown";
  const current = () => authorized(db, pilot, work, intent);
  if (!current()) return finish(uncertain());
  try {
    readProof(work.proofKey, "desktop");
    readProof(work.proofKey, "mobile");
  } catch {
    return finish(uncertain());
  }
  // Commit the attempted step before I/O. A lost response permits reads, never a blind second write.
  const checkpoint = (phase: "review" | "ready") => {
    return immediate(db, () => {
      if (!current()) return false;
      db.prepare("UPDATE jobs SET payload = ? WHERE id = ?")
        .run(JSON.stringify({ ...intent, phase }), work.id);
      intent.phase = phase;
      return true;
    });
  };

  try {
    const github = await connect(pilot, intent.prNumber);
    const marker = createHash("sha256").update(work.eventId).digest("hex");
    const body = `Visual sign-off for preview ${intent.revision} at commit ${intent.sha} only. Engineering review and merge are still required.\n\n<!-- minute:${marker} -->`;
    // Only a checkpointed ready operation can reconcile a closed, non-draft PR.
    // In that phase the workflow can only read, never comment or mark ready again.
    const matches = (head: Awaited<ReturnType<typeof github.head>>) =>
      (head.open || (intent.phase === "ready" && head.open === false && head.draft === false)) &&
      head.number === intent.prNumber && head.repoId === pilot.repoId && head.baseRepoId === pilot.repoId &&
      head.branch === work.runId && head.base === pilot.playground.github.defaultBranch && head.sha === intent.sha &&
      typeof head.draft === "boolean" && Boolean(head.node);

    let head = await github.head();
    if (!matches(head) || !current()) return finish(uncertain());
    if (intent.phase === "verify") {
      if (!checkpoint("review")) return finish("blocked");
      await github.comment(intent.sha, body);
    }
    if (!current()) return finish("unknown");
    if (!(await github.hasReview(intent.sha, body))) throw new Error("Review not confirmed");
    head = await github.head();
    if (!matches(head) || !current()) return finish("unknown");
    if (head.draft) {
      if (intent.phase === "ready") throw new Error("Ready state not confirmed");
      if (!checkpoint("ready")) return finish("unknown");
      await github.markReady(head.node);
      head = await github.head();
      if (!matches(head) || head.draft) throw new Error("Ready state not confirmed");
    }
    finish("done", !head.open);
  } catch {
    if (work.attempts >= 2 || !current()) return finish(uncertain());
    db.prepare(`UPDATE jobs SET status = 'queued', available_at = ?, error = 'handoff_reconcile'
      WHERE id = ? AND status = 'running' AND attempts = ?`)
      .run(Date.now() + 5000 * (work.attempts + 1), work.id, work.attempts + 1);
  }
}
