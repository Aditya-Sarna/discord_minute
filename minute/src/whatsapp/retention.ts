import { lstat, opendir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { day } from "./delivery.js";
import { audit, receiptHorizonMs } from "./identity.js";
import { immediate } from "./schema.js";

const batch = 100;
// Keep the whole graph when a worker, operator or provider may still need it.
const settled = `
  r.active_job_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.run_id = r.run_id AND j.status NOT IN ('done','failed'))
  AND NOT EXISTS (SELECT 1 FROM wa_publications p WHERE p.run_id = r.run_id)
  AND NOT EXISTS (SELECT 1 FROM wa_approvals a WHERE a.run_id = r.run_id AND a.handoff IN ('unknown','pending'))
  AND NOT EXISTS (SELECT 1 FROM wa_media m WHERE m.run_id = r.run_id AND m.state IN ('queued','running','confirm'))
  AND NOT EXISTS (SELECT 1 FROM wa_outbox o WHERE o.run_id = r.run_id AND o.state IN ('pending','sending','unknown'))
  AND NOT EXISTS (SELECT 1 FROM wa_actions a JOIN wa_outbox o ON o.id = a.outbox_id
    WHERE a.run_id = r.run_id AND o.state IN ('pending','sending','unknown'))
`;

function purgeRun(db: DatabaseSync, id: string) {
  // Remove only this run's rows. List prompts and receipt keys have their own lifetimes.
  for (const table of ["wa_media", "wa_actions", "wa_notifications", "wa_outbox", "wa_outcomes",
    "wa_github_receipts", "wa_approvals", "wa_revisions", "jobs", "wa_runs"]) {
    db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(id);
  }
  db.prepare("DELETE FROM runs WHERE id = ? AND surface = 'whatsapp'").run(id);
}

/** One bounded pass over the shared database. Never call the network or delete files in a transaction. */
export function pruneRecords(db: DatabaseSync, now = Date.now()) {
  const cutoff = now - receiptHorizonMs;
  return immediate(db, () => {
    const counts = { expired: 0, scrubbed: 0, purged: 0, receipts: 0 };
    const prune = (table: string, filter: string, limit: number) => Number(db.prepare(`
      DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${filter} LIMIT ${batch})
    `).run(limit).changes);
    prune("wa_invites", "coalesce(used_ms, void_ms, expires_ms) <= ?", now - day);
    prune("wa_audit", "at_ms <= ?", now - 90 * day);
    prune("wa_selections", "expires_ms <= ?", now);
    db.prepare(`UPDATE wa_outbox SET state = 'suppressed', payload_ref = NULL, updated_ms = ?
      WHERE id IN (SELECT id FROM wa_outbox WHERE state = 'pending' AND created_ms <= ? LIMIT ${batch})`)
      .run(now, now - day);
    const idle = now - 7 * day;
    for (const row of db.prepare(`
      SELECT r.run_id FROM wa_runs r JOIN runs s ON s.id = r.run_id
      WHERE s.surface = 'whatsapp' AND s.status = 'proof' AND json_valid(s.data) AND r.closed_ms IS NULL
        AND s.updated_at <= ? AND ${settled}
        AND NOT EXISTS (SELECT 1 FROM wa_outbox o WHERE o.run_id = r.run_id AND o.updated_ms > ?)
        AND NOT EXISTS (SELECT 1 FROM wa_actions a WHERE a.run_id = r.run_id AND a.expires_ms > ?)
      ORDER BY s.updated_at LIMIT ${batch}
    `).all(new Date(idle).toISOString(), idle, now)) {
      const id = String(row.run_id);
      db.prepare("UPDATE wa_runs SET closed_ms = ?, version = version + 1 WHERE run_id = ?").run(now, id);
      db.prepare(`UPDATE runs SET status = 'exited', updated_at = ?,
        data = json_set(data, '$.status','exited','$.exitReason','expired','$.updatedAt',?)
        WHERE id = ?`).run(new Date(now).toISOString(), new Date(now).toISOString(), id);
      audit(db, now, null, "expire", id, "closed", "inactive_draft");
      counts.expired++;
    }
    const rows = db.prepare(`
      WITH candidates AS (
        SELECT r.run_id, r.closed_ms, r.scrubbed_ms, (r.closed_ms <= ?
          AND NOT EXISTS (SELECT 1 FROM wa_outbox o WHERE o.run_id = r.run_id AND o.updated_ms > ?)
          AND NOT EXISTS (SELECT 1 FROM wa_github_receipts h WHERE h.run_id = r.run_id AND h.received_ms > ?)) AS purge
        FROM wa_runs r JOIN runs s ON s.id = r.run_id
        WHERE s.surface = 'whatsapp' AND r.closed_ms <= ? AND ${settled}
      )
      SELECT run_id, purge FROM candidates WHERE scrubbed_ms IS NULL OR purge ORDER BY closed_ms LIMIT ${batch}
    `).all(cutoff, cutoff, cutoff, now);
    for (const row of rows) {
      const id = String(row.run_id);
      if (row.purge) {
        purgeRun(db, id);
        counts.purged++;
      } else {
        // Rebuild from an allowlist instead of trying to enumerate every sensitive Run field.
        db.prepare(`UPDATE runs SET data = json_object('id', id, 'surface', surface, 'threadId', thread_id,
          'status', status, 'prNumber', pr_number, 'playgroundId', playground_id, 'updatedAt', updated_at)
          WHERE id = ? AND surface = 'whatsapp'`).run(id);
        db.prepare("UPDATE jobs SET payload = '{}', error = NULL WHERE run_id = ?").run(id);
        db.prepare("UPDATE wa_runs SET scrubbed_ms = ? WHERE run_id = ?").run(now, id);
        counts.scrubbed++;
      }
    }

    prune("wa_media", `expires_ms <= ? AND state IN ('expired','failed','used')
      AND (prompt_id IS NULL OR EXISTS (SELECT 1 FROM wa_outbox o WHERE o.id = wa_media.prompt_id
        AND o.state IN ('accepted','suppressed','failed')))`, cutoff);
    const prompts = db.prepare(`SELECT id FROM wa_outbox o WHERE run_id IS NULL AND updated_ms <= ?
      AND state IN ('accepted','suppressed','failed') AND NOT EXISTS (SELECT 1 FROM wa_media WHERE prompt_id = o.id)
      AND NOT EXISTS (SELECT 1 FROM wa_selections WHERE outbox_id = o.id)
      AND NOT EXISTS (SELECT 1 FROM wa_actions WHERE source_id = o.id OR (outbox_id = o.id AND expires_ms > ?))
      LIMIT ${batch}`).all(cutoff, now);
    for (const { id } of prompts) {
      db.prepare("DELETE FROM wa_actions WHERE outbox_id = ?").run(id);
      db.prepare("DELETE FROM wa_outbox WHERE id = ?").run(id);
    }
    counts.receipts = prune("wa_events", `received_ms <= ? AND decision NOT IN ('stop_review','identity_review','pending')
      AND job_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM wa_runs WHERE start_event_id = wa_events.id)
      AND NOT EXISTS (SELECT 1 FROM wa_revisions WHERE event_id = wa_events.id)
      AND NOT EXISTS (SELECT 1 FROM wa_actions WHERE used_event_id = wa_events.id)
      AND NOT EXISTS (SELECT 1 FROM wa_approvals WHERE event_id = wa_events.id)
      AND NOT EXISTS (SELECT 1 FROM wa_media WHERE event_id = wa_events.id OR confirmed_event_id = wa_events.id)
      AND NOT EXISTS (SELECT 1 FROM wa_outbox o WHERE o.endpoint_id = wa_events.endpoint_id AND o.wamid = wa_events.wamid)`,
    cutoff);
    prune("wa_grants", `revoked_ms <= ? AND NOT EXISTS (SELECT 1 FROM wa_runs WHERE grant_id = wa_grants.id)
      AND NOT EXISTS (SELECT 1 FROM wa_outbox WHERE grant_id = wa_grants.id)
      AND NOT EXISTS (SELECT 1 FROM wa_media WHERE grant_id = wa_grants.id)`, cutoff);
    prune("wa_bindings", `revoked_ms <= ? AND NOT EXISTS (SELECT 1 FROM wa_grants WHERE binding_id = wa_bindings.id)
      AND NOT EXISTS (SELECT 1 FROM wa_identity_reviews WHERE binding_id = wa_bindings.id)`, cutoff);
    return counts;
  });
}

const directory = /^wa-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** Use only the private data directory belonging to this database. Ignore unrelated checkout and proof names. */
export async function pruneFiles(db: DatabaseSync, root: string, now = Date.now()) {
  const base = await realpath(root);
  const counts = { removed: 0, skipped: 0 };
  const reserved = db.prepare("SELECT 1 FROM wa_publications WHERE proof_key GLOB ? LIMIT 1");
  const keepProof = db.prepare(`SELECT 1 FROM wa_revisions v JOIN wa_runs r ON r.run_id = v.run_id
    WHERE v.proof_key GLOB ? AND (r.closed_ms IS NULL OR r.closed_ms > ? OR NOT (${settled})) LIMIT 1`);
  for (const kind of ["proof", "workspaces"]) {
    const parent = join(base, kind);
    const stat = await lstat(parent).catch(error => { if (!missing(error)) throw error; });
    if (!stat) continue;
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(parent) !== parent) {
      counts.skipped++;
      continue;
    }
    const entries = await opendir(parent);
    for await (const entry of entries) {
      if (counts.removed >= batch) return counts;
      if (!directory.test(entry.name)) continue;
      const path = resolve(parent, entry.name);
      try {
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) {
          counts.skipped++;
          continue;
        }
        const key = entry.name + "/*";
        if (info.mtimeMs > now - day || reserved.get(key) || (kind === "proof" && keepProof.get(key, now - 7 * day))) continue;
        await rm(path, { recursive: true });
        counts.removed++;
      } catch (error) {
        if (!missing(error)) counts.skipped++;
      }
    }
  }
  return counts;
}
