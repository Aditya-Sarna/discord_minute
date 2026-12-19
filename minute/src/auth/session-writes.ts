import type { DatabaseSync } from "node:sqlite";

/// @brief Updates last_seen_at for an active session.
/// @param db Open SQLite database handle.
/// @param idHash SHA-256 hex digest of the raw session token.
/// @param now Current epoch timestamp in milliseconds.
export function touchSessionLastSeen(db: DatabaseSync, idHash: string, now: number): void {
  db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ? AND revoked_at IS NULL").run(now, idHash);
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
