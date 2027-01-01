import type { DatabaseSync } from "node:sqlite";
import type { AuthSession } from "./sessions.js";
import type { SessionLimitsMs } from "./session-limits.js";

type SessionListRow = {
  id_hash: string;
  user_id: string;
  device_id: string;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
};

/// @brief Lists usable sessions for a user ordered by most recently active.
///
/// Sessions past the idle limit or the maximum age are left out, using the same rule as requireSession.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param now Current epoch timestamp in milliseconds.
/// @param limits Idle timeout and maximum session age in milliseconds.
/// @return Array of active AuthSession records.
export function listActiveSessionsForUser(
  db: DatabaseSync,
  userId: string,
  now: number,
  limits: SessionLimitsMs,
): AuthSession[] {
  const rows = db
    .prepare(
      "SELECT id_hash, user_id, device_id, created_at, last_seen_at, revoked_at, revoked_reason FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND ? - created_at <= ? AND ? - last_seen_at <= ? ORDER BY last_seen_at DESC, created_at DESC",
    )
    .all(userId, now, limits.maxSessionMs, now, limits.idleTimeoutMs) as SessionListRow[];
  return rows.map((row) => ({
    idHash: row.id_hash,
    userId: row.user_id,
    deviceId: row.device_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
  }));
}
