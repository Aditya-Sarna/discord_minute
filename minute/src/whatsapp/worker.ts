import type { DatabaseSync } from "node:sqlite";
import { LIMITS } from "../limits.js";
import { saveRun } from "../store.js";
import type { Run } from "../types.js";
import { activeRecipient, type Pilot } from "./access.js";
import { whatsappAdapter } from "./adapter.js";
import { hasStopReview } from "./consent.js";
import { authorizeRun } from "./events.js";
import { endpointId } from "./identity.js";
import { buildPreview, type Preview } from "./preview.js";
import { immediate } from "./schema.js";

type Work = {
  id: string; runId: string; grantId: string; version: number; revision: number;
  type: "start" | "iterate"; payload: string; providerMs: number; previousSha: string | null;
};

function pick(db: DatabaseSync, pilot: Pilot) {
  const endpoint = endpointId(db, pilot.destination);
  if (!endpoint || hasStopReview(db, endpoint)) return;
  return immediate(db, () => {
    const work = db.prepare(`
      SELECT j.id, j.run_id AS runId, j.type, j.payload, r.grant_id AS grantId,
        r.version, r.revision, v.commit_sha AS previousSha, e.provider_ms AS providerMs
      FROM jobs j JOIN wa_runs r ON r.active_job_id = j.id AND r.run_id = j.run_id
      JOIN wa_events e ON e.job_id = j.id AND e.kind = 'inbound'
      JOIN wa_grants g ON g.id = r.grant_id
      LEFT JOIN wa_revisions v ON v.run_id = r.run_id AND v.revision = r.revision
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
  if (!access || work.providerMs <= (access.requester.consentMs ?? 0)) return;
  const owner = authorizeRun(db, {
    ...access, runId: work.runId, providerMs: work.providerMs, lookupKey: pilot.keys.lookup,
  });
  if (owner?.version !== work.version || owner.activeJobId !== work.id || owner.revision !== work.revision ||
      owner.run.status !== (work.type === "start" ? "classifying" : "working") ||
      (work.type === "iterate") !== Boolean(work.previousSha)) return;
  return owner.run;
}

type Claim = Pick<Work, "id" | "runId" | "version" | "revision">;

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
  const row = db.prepare(`SELECT s.data FROM runs s JOIN wa_runs r ON r.run_id = s.id
    WHERE r.run_id = ? AND r.version = ? AND r.active_job_id = ? AND r.closed_ms IS NULL
      AND s.surface = 'whatsapp'`).get(work.runId, work.version, work.id);
  if (row) {
    const run = JSON.parse(String(row.data)) as Run;
    if (run.id !== work.runId || run.surface !== "whatsapp") throw new Error("Invalid interrupted preview");
    run.status = work.revision ? "proof" : "exited";
    release(db, work, run, work.revision, reason);
    return;
  }
  db.prepare("UPDATE jobs SET status = 'failed', error = ?, payload = '{}' WHERE id = ?").run(reason, work.id);
  db.prepare(`UPDATE wa_runs SET active_job_id = NULL, version = version + 1
    WHERE run_id = ? AND active_job_id = ? AND closed_ms IS NOT NULL`).run(work.runId, work.id);
}

// A crash can fall between a push and publication. Never replay that job automatically.
export function recoverPreviewJobs(db: DatabaseSync) {
  immediate(db, () => {
    const interrupted = db.prepare(`
      SELECT j.id, j.run_id AS runId, r.version, r.revision FROM jobs j
      JOIN wa_runs r ON r.active_job_id = j.id AND r.run_id = j.run_id
      JOIN runs s ON s.id = r.run_id AND s.surface = 'whatsapp'
      WHERE j.type IN ('start','iterate') AND j.status = 'running'
    `).all() as Claim[];
    for (const row of interrupted) abandon(db, row, "interrupted");
  });
}

export async function workOnce(db: DatabaseSync, pilot: Pilot, build = buildPreview) {
  const work = pick(db, pilot);
  if (!work) return;
  const deadline = Date.now() + LIMITS.jobTimeoutMs;
  const target = { runId: work.runId, grantId: work.grantId, effectKey: work.id };
  const guard = () => {
    if (Date.now() >= deadline || !authorized(db, pilot, work)) throw new Error("Expired WhatsApp job");
  };
  let preview: Preview | undefined;
  let failed = false;
  let text = "";
  let timeout: NodeJS.Timeout | undefined;
  try {
    const run = authorized(db, pilot, work);
    if (!run) throw new Error("Inactive WhatsApp job");
    text = work.type === "start" ? run.request : JSON.parse(work.payload).text;
    if (typeof text !== "string" || !text.trim()) throw new Error("Empty WhatsApp job");
    const chat = whatsappAdapter(db, pilot.keys.encryption, target);
    await chat.postOrUpdateStatus(`Preparing preview ${work.revision + 1}…`);
    preview = await Promise.race([
      build({ pilot, run, text, guard, previousSha: work.previousSha ?? undefined }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("WhatsApp preview timeout")), LIMITS.jobTimeoutMs);
      }),
    ]);
    guard();
  } catch {
    failed = true;
  } finally {
    clearTimeout(timeout);
  }

  immediate(db, () => {
    const run = authorized(db, pilot, work);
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
    db.prepare("INSERT INTO wa_revisions (run_id, revision, commit_sha, proof_key, created_ms) VALUES (?, ?, ?, ?, ?)")
      .run(work.runId, revision, preview.sha, preview.key, Date.now());
    run.status = "proof";
    run.prNumber = preview.number;
    run.prUrl = preview.url;
    run.iterationCount = revision - 1;
    run.lastSummary = preview.proof.caption;
    run.lastVisualOp = preview.lastOp;
    if (work.revision) run.request += "\n\nTweak: " + text;
    release(db, work, run, revision);
    const chat = whatsappAdapter(db, pilot.keys.encryption, { ...target, revision, effectKey: `${revision}/desktop` });
    void chat.postProof(preview.proof, run);
  });
}
