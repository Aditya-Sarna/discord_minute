import type { DatabaseSync } from "node:sqlite";
import { day } from "./delivery.js";

/** Endpoint totals only. Never return requests, credentials, addresses or callback identifiers. */
export function pilotStatus(db: DatabaseSync, endpoint: string, now = Date.now()) {
  const counts = (query: string, ...args: (string | number)[]) => ({
    ...db.prepare(query).get(...args),
  });
  const backlog = (query: string) => counts(`
    SELECT count(*) AS due, coalesce(max(? - due_ms), 0) AS oldestDueMs
    FROM (${query}) WHERE due_ms <= ?`, now, endpoint, now);
  const byEndpoint = `JOIN wa_grants g ON g.id = r.grant_id JOIN wa_bindings b ON b.id = g.binding_id`;
  const since = now - day;
  return {
    jobs: backlog(`SELECT j.available_at AS due_ms FROM jobs j JOIN wa_runs r ON r.active_job_id = j.id
      ${byEndpoint} WHERE b.endpoint_id = ? AND j.status = 'queued'`),
    messages: backlog(`SELECT due_ms FROM wa_outbox WHERE endpoint_id = ? AND state = 'pending'`),
    media: backlog(`SELECT e.received_ms AS due_ms FROM wa_media m JOIN wa_events e ON e.id = m.event_id
      WHERE e.endpoint_id = ? AND m.state = 'queued'`),
    outcomes: backlog(`SELECT max(r.check_after_ms, a.approved_ms) AS due_ms FROM wa_runs r ${byEndpoint}
      JOIN wa_approvals a ON a.run_id = r.run_id AND a.revision = r.revision
      WHERE b.endpoint_id = ? AND r.closed_ms IS NULL AND a.handoff = 'done'`),
    holds: counts(`SELECT
      (SELECT count(*) FROM wa_events WHERE endpoint_id = ? AND decision = 'identity_review') AS identities,
      (SELECT count(*) FROM jobs j JOIN wa_runs r ON r.active_job_id = j.id ${byEndpoint}
        WHERE b.endpoint_id = ? AND j.error = 'invalid_run') AS invalidRuns,
      (SELECT count(*) FROM wa_events WHERE endpoint_id = ? AND decision = 'stop_review') AS stops,
      (SELECT count(*) FROM wa_outbox WHERE endpoint_id = ? AND state = 'unknown') AS sends,
      (SELECT count(*) FROM wa_approvals a JOIN wa_runs r ON r.run_id = a.run_id ${byEndpoint}
        WHERE b.endpoint_id = ? AND a.handoff = 'unknown') AS handoffs,
      (SELECT count(*) FROM wa_publications p JOIN wa_runs r ON r.run_id = p.run_id ${byEndpoint}
        WHERE b.endpoint_id = ? AND p.state = 'unknown') AS publications`, endpoint, endpoint, endpoint, endpoint, endpoint, endpoint),
    messagesCreatedLast24h: counts(`SELECT count(*) AS total,
      count(*) FILTER (WHERE state = 'failed' OR delivery = 'failed') AS failed,
      count(*) FILTER (WHERE state = 'suppressed') AS suppressed,
      count(*) FILTER (WHERE state = 'accepted' AND mode = 'template') AS acceptedTemplates,
      count(*) FILTER (WHERE mode = 'template' AND delivery IN ('delivered','read')) AS confirmedTemplates
      FROM wa_outbox WHERE endpoint_id = ? AND created_ms > ? AND created_ms <= ?`, endpoint, since, now),
    previewsLast24h: counts(`SELECT count(*) AS published,
      round(avg(max(0, v.created_ms - e.received_ms))) AS meanLatencyMs,
      count(*) FILTER (WHERE v.created_ms - e.provider_ms < ?) AS withinRequestWindow
      FROM wa_revisions v JOIN wa_runs r ON r.run_id = v.run_id ${byEndpoint}
      LEFT JOIN wa_events e ON e.id = v.event_id
      WHERE b.endpoint_id = ? AND v.created_ms > ? AND v.created_ms <= ?`,
    day, endpoint, since, now),
  };
}
