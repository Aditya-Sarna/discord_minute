import type { DatabaseSync } from "node:sqlite";
import { LIMITS } from "../limits.js";
import { saveRun } from "../store.js";
import type { Run } from "../types.js";
import { activeRecipient, type Pilot } from "./access.js";
import { whatsappAdapter } from "./adapter.js";
import { hasStopReview } from "./consent.js";
import { authorizeRun, ownedRun } from "./events.js";
import { audit, endpointId, seal, unseal, type Scope } from "./identity.js";
import { buildPreview, publishedPreview, type Candidate, type Preview } from "./preview.js";
import { immediate } from "./schema.js";

type Work = {
  id: string; runId: string; grantId: string; version: number; revision: number;
  type: "start" | "iterate"; payload: string; providerMs: number; previousSha: string | null;
  attempts: number; candidate: Uint8Array | null; sha: string | null; proofKey: string | null;
  recheck: number;
};

function pick(db: DatabaseSync, pilot: Pilot) {
  const endpoint = endpointId(db, pilot.destination);
  if (!endpoint || hasStopReview(db, endpoint)) return;
  return immediate(db, () => {
    const work = db.prepare(`
      SELECT j.id, j.run_id AS runId, j.type, j.payload, r.grant_id AS grantId,
        r.version, r.revision, v.commit_sha AS previousSha, e.provider_ms AS providerMs, j.attempts,
        p.encrypted AS candidate, p.commit_sha AS sha, p.proof_key AS proofKey,
        j.error IS 'publication_recheck' AS recheck
      FROM jobs j JOIN wa_runs r ON r.active_job_id = j.id AND r.run_id = j.run_id
      JOIN wa_events e ON e.job_id = j.id AND e.kind = 'inbound'
      JOIN wa_grants g ON g.id = r.grant_id
      LEFT JOIN wa_revisions v ON v.run_id = r.run_id AND v.revision = r.revision
      LEFT JOIN wa_publications p ON p.job_id = j.id AND p.run_id = r.run_id
      WHERE j.status = 'queued' AND j.type IN ('start','iterate') AND j.available_at <= ?
        AND e.endpoint_id = ? AND g.playground_id = ? AND r.repo_id = ?
      ORDER BY j.created_at, j.rowid LIMIT 1
    `).get(Date.now(), endpoint, pilot.playground.id, pilot.repoId) as Work | undefined;
    if (!work) return;
    db.prepare("UPDATE jobs SET status = 'running', attempts = attempts + 1 WHERE id = ?").run(work.id);
    return work;
  });
}

function authorized(db: DatabaseSync, pilot: Pilot, work: Work) {
  const access = activeRecipient(db, pilot, work.grantId);
  if (!access || (work.recheck && !work.candidate)) return;
  const request = work.providerMs > (access.requester.consentMs ?? 0) && authorizeRun(db, {
    ...access, runId: work.runId, providerMs: work.providerMs, lookupKey: pilot.keys.lookup,
  });
  // A scoped operator may verify the existing checkpoint after a consent gap.
  // Keep the live grant and job checks, and never resume a stale request.
  const owner = request || (work.recheck ? ownedRun(db, access.scope, access.requester, work.runId) : undefined);
  if (owner?.closedMs !== null || owner.version !== work.version || owner.activeJobId !== work.id || owner.revision !== work.revision ||
      owner.run.status !== (work.type === "start" ? "classifying" : "working") ||
      (work.type === "iterate") !== Boolean(work.previousSha)) return;
  return { run: owner.run, deliver: Boolean(request) };
}

type Claim = Pick<Work, "id" | "runId" | "version" | "revision">;

function publicationContext(work: Work) {
  return ["publication", work.id, work.runId, work.grantId, String(work.version), String(work.revision)];
}

function recoverPublication(db: DatabaseSync, work: Claim, retry: boolean) {
  const state = retry ? "checking" : "unknown";
  db.prepare("UPDATE wa_publications SET state = ? WHERE job_id = ?").run(state, work.id);
  db.prepare(`UPDATE jobs SET status = ?, available_at = ?, error = ? WHERE id = ?`)
    .run(retry ? "queued" : "failed", Date.now() + 30_000, "publication_" + state, work.id);
  db.prepare(`UPDATE wa_outbox SET state = 'suppressed', payload_ref = NULL, updated_ms = ?
    WHERE run_id = ? AND effect_key = ? AND state = 'pending'`).run(Date.now(), work.runId, "status/" + work.id);
  if (!retry) audit(db, Date.now(), null, "preview", work.runId, "held", "publication_unknown");
}

/** After an operator checks the draft, permit another read-back of the same job only. */
export function recheckPublication(db: DatabaseSync, scope: Scope, runId: string, operator: string) {
  return immediate(db, () => {
    const job = db.prepare(`
      SELECT j.id FROM wa_publications p JOIN wa_runs r ON r.run_id = p.run_id AND r.active_job_id = p.job_id
      JOIN jobs j ON j.id = p.job_id AND j.run_id = r.run_id
      JOIN wa_grants g ON g.id = r.grant_id JOIN wa_bindings b ON b.id = g.binding_id
      WHERE p.run_id = ? AND p.state = 'unknown' AND j.status = 'failed' AND r.closed_ms IS NULL
        AND b.endpoint_id = ? AND g.playground_id = ? AND r.repo_id = ?
    `).get(runId, scope.endpointId, scope.playgroundId, scope.repoId);
    if (!job) throw new Error("No unresolved WhatsApp publication in scope");
    db.prepare("UPDATE wa_publications SET state = 'checking' WHERE job_id = ?").run(job.id);
    db.prepare("UPDATE jobs SET status = 'queued', available_at = ?, error = 'publication_recheck' WHERE id = ?")
      .run(Date.now(), job.id);
    audit(db, Date.now(), operator, "preview", runId, "queued", "publication_recheck");
  });
}

function release(db: DatabaseSync, work: Claim, run: Run, revision: number, error?: string) {
  const closed = run.status === "exited" || run.status === "refused";
  const result = db.prepare(`
    UPDATE wa_runs SET version = version + 1, revision = ?, pr_number = ?, active_job_id = NULL, closed_ms = ?
    WHERE run_id = ? AND version = ? AND active_job_id = ? AND closed_ms IS NULL
  `).run(revision, run.prNumber ?? null, closed ? Date.now() : null, work.runId, work.version, work.id);
  if (!result.changes) throw new Error("Lost WhatsApp job claim");
  saveRun(run, db);
  db.prepare("UPDATE jobs SET status = ?, error = ?, payload = '{}' WHERE id = ?")
    .run(error ? "failed" : "done", error ?? null, work.id);
  db.prepare(`UPDATE wa_outbox SET state = 'suppressed', payload_ref = NULL, updated_ms = ?
    WHERE run_id = ? AND state = 'pending' AND (effect_key = ? OR revision < ? OR effect_key GLOB 'confirm/*')`)
    .run(Date.now(), work.runId, "status/" + work.id, revision);
}

function abandon(db: DatabaseSync, work: Claim, reason: "inactive" | "interrupted") {
  const row = db.prepare(`SELECT s.data, r.pr_number FROM runs s JOIN wa_runs r ON r.run_id = s.id
    WHERE r.run_id = ? AND r.version = ? AND r.active_job_id = ? AND r.closed_ms IS NULL
      AND s.surface = 'whatsapp'`).get(work.runId, work.version, work.id);
  if (row) {
    let run: Run | undefined;
    try {
      run = JSON.parse(String(row.data)) as Run;
    } catch {
      // Preserve the inconsistent record for review without blocking other requests on startup.
    }
    if (!run || run.id !== work.runId || run.surface !== "whatsapp" || (run.prNumber ?? null) !== row.pr_number) {
      db.prepare("UPDATE jobs SET status = 'failed', error = 'invalid_run', payload = '{}' WHERE id = ?").run(work.id);
      audit(db, Date.now(), null, "preview", work.runId, "held", "invalid_run");
      return;
    }
    run.status = work.revision ? "proof" : "exited";
    release(db, work, run, work.revision, reason);
    return;
  }
  db.prepare("UPDATE jobs SET status = 'failed', error = ?, payload = '{}' WHERE id = ?").run(reason, work.id);
  db.prepare(`UPDATE wa_runs SET active_job_id = NULL, version = version + 1
    WHERE run_id = ? AND active_job_id = ? AND closed_ms IS NOT NULL`).run(work.runId, work.id);
}

// Resume only the read-back of a checkpointed write. A build without a checkpoint is abandoned.
export function recoverPreviewJobs(db: DatabaseSync) {
  immediate(db, () => {
    const interrupted = db.prepare(`
      SELECT j.id, j.run_id AS runId, r.version, r.revision FROM jobs j
      JOIN wa_runs r ON r.active_job_id = j.id AND r.run_id = j.run_id
      JOIN runs s ON s.id = r.run_id AND s.surface = 'whatsapp'
      WHERE j.type IN ('start','iterate') AND j.status = 'running'
    `).all() as Claim[];
    for (const row of interrupted) {
      if (db.prepare("SELECT 1 FROM wa_publications WHERE job_id = ?").get(row.id)) {
        db.prepare("UPDATE jobs SET status = 'queued', available_at = ? WHERE id = ?").run(Date.now(), row.id);
      } else abandon(db, row, "interrupted");
    }
  });
}

export async function workOnce(db: DatabaseSync, pilot: Pilot, build = buildPreview) {
  const work = pick(db, pilot);
  if (!work) return;
  const deadline = Date.now() + LIMITS.jobTimeoutMs;
  let finished = false;
  const target = { runId: work.runId, grantId: work.grantId, effectKey: work.id };
  const guard = () => {
    if (finished || Date.now() >= deadline || !authorized(db, pilot, work)) throw new Error("Expired WhatsApp job");
  };
  const checkpoint = (candidate: Candidate) => immediate(db, () => {
    guard();
    const encrypted = seal(publicationContext(work), JSON.stringify(candidate), pilot.keys.encryption);
    db.prepare(`INSERT INTO wa_publications(job_id, run_id, commit_sha, proof_key, encrypted, state, created_ms)
      VALUES (?, ?, ?, ?, ?, 'checking', ?)`).run(work.id, work.runId, candidate.sha, candidate.key, encrypted, Date.now());
  });
  let preview: Preview | undefined;
  let failed = false;
  let text = "";
  let timeout: NodeJS.Timeout | undefined;
  try {
    const run = authorized(db, pilot, work)?.run;
    if (!run) throw new Error("Inactive WhatsApp job");
    text = work.type === "start" ? run.request : JSON.parse(work.payload).text;
    if (typeof text !== "string" || !text.trim()) throw new Error("Empty WhatsApp job");
    let task: Promise<Preview | undefined>;
    if (work.candidate) {
      const saved = JSON.parse(unseal(publicationContext(work), work.candidate, pilot.keys.encryption)) as Candidate;
      if (saved.key !== work.proofKey || saved.sha !== work.sha) throw new Error("Publication mismatch");
      task = publishedPreview(pilot, run, saved);
    } else {
      const chat = whatsappAdapter(db, pilot.keys.encryption, target);
      await chat.postOrUpdateStatus(`Preparing preview ${work.revision + 1}…`);
      guard();
      task = build({ pilot, run, text, guard, checkpoint, previousSha: work.previousSha ?? undefined });
    }
    preview = await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("WhatsApp preview timeout")), LIMITS.jobTimeoutMs);
      }),
    ]);
    guard();
  } catch {
    failed = true;
  } finally {
    finished = true;
    clearTimeout(timeout);
  }

  immediate(db, () => {
    const authorization = authorized(db, pilot, work);
    const run = authorization?.run;
    const publication = db.prepare("SELECT commit_sha, proof_key FROM wa_publications WHERE job_id = ?").get(work.id);
    if (publication && (!run || failed || !preview || publication.commit_sha !== preview.sha ||
        publication.proof_key !== preview.key)) {
      return recoverPublication(db, work, Boolean(run) && !work.recheck && work.attempts < 3);
    }
    if (!run) return abandon(db, work, "inactive");
    if (failed || !preview) {
      run.status = work.revision ? "proof" : failed ? "exited" : "refused";
      release(db, work, run, work.revision, failed ? "preview_failed" : undefined);
      const chat = whatsappAdapter(db, pilot.keys.encryption, { ...target, revision: work.revision || undefined });
      const reason = failed ? "I couldn’t prepare this preview." : "Please keep the request to a small visual or copy change.";
      void chat.postRefuse(reason + (work.revision ?
        ` Reply to preview ${work.revision} to try another edit.` : " Try again with NEW and a short description."));
      return;
    }
    const revision = work.revision + 1;
    db.prepare("DELETE FROM wa_publications WHERE job_id = ?").run(work.id);
    db.prepare(`INSERT INTO wa_revisions (run_id, revision, commit_sha, proof_key, created_ms, event_id)
      VALUES (?, ?, ?, ?, ?, (SELECT id FROM wa_events WHERE job_id = ?))`)
      .run(work.runId, revision, preview.sha, preview.key, Date.now(), work.id);
    run.status = authorization.deliver ? "proof" : "exited";
    run.prNumber = preview.number;
    run.prUrl = preview.url;
    run.iterationCount = revision - 1;
    run.lastSummary = preview.proof.caption;
    run.lastVisualOp = preview.lastOp;
    if (work.revision) run.request += "\n\nTweak: " + text;
    release(db, work, run, revision);
    if (!authorization.deliver) {
      audit(db, Date.now(), null, "preview", work.runId, "reconciled", "no_delivery");
      return;
    }
    const chat = whatsappAdapter(db, pilot.keys.encryption, { ...target, revision, effectKey: `${revision}/desktop` });
    void chat.postProof(preview.proof, run);
  });
}
