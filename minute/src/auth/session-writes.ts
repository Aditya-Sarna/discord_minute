import type { DatabaseSync } from "node:sqlite";

/// @brief Updates last_seen_at for an active session.
/// @param db Open SQLite database handle.
/// @param idHash SHA-256 hex digest of the raw session token.
/// @param now Current epoch timestamp in milliseconds.
export function touchSessionLastSeen(db: DatabaseSync, idHash: string, now: number): void {
  db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ? AND revoked_at IS NULL").run(now, idHash);
}

/// @brief Revokes a user's sessions that are past the idle limit or the maximum age.
///
/// Uses the same rule as requireSession, so a session that could no longer be used
/// does not count toward the device limit. The reason is max_age when both apply.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param now Current epoch timestamp in milliseconds.
/// @param limits Idle timeout and maximum session age in milliseconds.
/// @return Number of sessions revoked.
export function revokeExpiredSessionsForUser(
  db: DatabaseSync,
  userId: string,
  now: number,
  limits: { idleTimeoutMs: number; maxSessionMs: number },
): number {
  const result = db
    .prepare(
      `UPDATE sessions
       SET revoked_at = ?, revoked_reason = CASE WHEN ? - created_at > ? THEN 'max_age' ELSE 'idle' END
       WHERE user_id = ? AND revoked_at IS NULL AND (? - created_at > ? OR ? - last_seen_at > ?)`,
    )
    .run(now, now, limits.maxSessionMs, userId, now, limits.maxSessionMs, now, limits.idleTimeoutMs);
  return Number(result.changes);
}

/// @brief Marks an active session revoked with the supplied reason.
/// @param db Open SQLite database handle.
/// @param idHash SHA-256 hex digest of the raw session token.
/// @param reason Machine-readable revocation reason.
/// @param now Current epoch timestamp in milliseconds.
/// @return True when an active session row was revoked.
export function revokeSessionByTokenHash(db: DatabaseSync, idHash: string, reason: string, now: number): boolean {
  const result = db
    .prepare("UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE id_hash = ? AND revoked_at IS NULL")
    .run(now, reason, idHash);
  return result.changes === 1;
}
