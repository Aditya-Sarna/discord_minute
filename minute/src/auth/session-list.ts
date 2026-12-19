import type { DatabaseSync } from "node:sqlite";
import type { AuthSession } from "./sessions.js";

type SessionListRow = {
  id_hash: string;
  user_id: string;
  device_id: string;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
};

/// @brief Lists active sessions for a user ordered by most recently active.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @return Array of active AuthSession records.
export function listActiveSessionsForUser(db: DatabaseSync, userId: string): AuthSession[] {
  const rows = db
    .prepare(
      "SELECT id_hash, user_id, device_id, created_at, last_seen_at, revoked_at, revoked_reason FROM sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC, created_at DESC",
    )
    .all(userId) as SessionListRow[];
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
