import type { DatabaseSync } from "node:sqlite";
import { withDbTransaction } from "./tx.js";

/// @brief Deactivated user whose inactivity warning has not been sent yet.
export type WarningCandidate = { id: string; email: string };

/// @brief Result of recording a successful sign-in.
export type SigninRecord = { reactivated: boolean };

/// @brief Lists active, non-deactivated users whose inactivity baseline is at or before the cutoff.
/// @param db Open SQLite database handle.
/// @param cutoff Epoch milliseconds; users with no sign-in after this moment are inactive.
/// @return User ids, oldest baseline first.
export function listInactiveUserIds(db: DatabaseSync, cutoff: number): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM users
       WHERE status = 'active' AND deactivated_at IS NULL
         AND COALESCE(last_successful_signin_at, created_at) <= ?
       ORDER BY COALESCE(last_successful_signin_at, created_at) ASC, id ASC`,
    )
    .all(cutoff) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/// @brief Deactivates one user and ends all of their sessions in one transaction.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param now Current epoch milliseconds.
/// @param cutoff Inactivity cutoff, re-checked so a user who just signed in is skipped.
/// @return True when the user was deactivated.
export function deactivateUser(db: DatabaseSync, userId: string, now: number, cutoff: number): boolean {
  return withDbTransaction(db, () => {
    const result = db
      .prepare(
        `UPDATE users SET deactivated_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND deactivated_at IS NULL
           AND COALESCE(last_successful_signin_at, created_at) <= ?`,
      )
      .run(now, now, userId, cutoff);
    if (result.changes !== 1) return false;
    db.prepare(
      "UPDATE sessions SET revoked_at = ?, revoked_reason = 'inactive_deactivated' WHERE user_id = ? AND revoked_at IS NULL",
    ).run(now, userId);
    return true;
  });
}

/// @brief Lists deactivated users that still need their one warning email.
/// @param db Open SQLite database handle.
/// @param limit Maximum number of users to return.
/// @return Candidates that are neither reserved nor already warned, oldest deactivation first.
export function listWarningCandidates(db: DatabaseSync, limit: number): WarningCandidate[] {
  return db
    .prepare(
      `SELECT id, email FROM users
       WHERE deactivated_at IS NOT NULL AND inactivity_warning_sent_at IS NULL
         AND inactivity_warning_reserved_at IS NULL
       ORDER BY deactivated_at ASC, id ASC LIMIT ?`,
    )
    .all(limit) as WarningCandidate[];
}

/// @brief Reserves a user so that no other run can pick them for the warning.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param now Current epoch milliseconds.
/// @return True only when this call made the reservation.
export function reserveWarning(db: DatabaseSync, userId: string, now: number): boolean {
  const result = db
    .prepare(
      `UPDATE users SET inactivity_warning_reserved_at = ?
       WHERE id = ? AND deactivated_at IS NOT NULL
         AND inactivity_warning_sent_at IS NULL AND inactivity_warning_reserved_at IS NULL`,
    )
    .run(now, userId);
  return result.changes === 1;
}

/// @brief Records a successfully delivered warning and schedules the deletion.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param sentAt Time the email was successfully sent.
/// @param deletionDueAt Deletion time, 14 days after sentAt.
/// @return True when the reservation was converted into a sent warning.
export function markWarningSent(db: DatabaseSync, userId: string, sentAt: number, deletionDueAt: number): boolean {
  const result = db
    .prepare(
      `UPDATE users SET inactivity_warning_sent_at = ?, deletion_due_at = ?, inactivity_warning_reserved_at = NULL
       WHERE id = ? AND deactivated_at IS NOT NULL AND inactivity_warning_sent_at IS NULL
         AND inactivity_warning_reserved_at IS NOT NULL`,
    )
    .run(sentAt, deletionDueAt, userId);
  return result.changes === 1;
}

/// @brief Clears an unsent reservation so a later run can retry the warning.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @return True when a reservation was cleared.
export function clearWarningReservation(db: DatabaseSync, userId: string): boolean {
  const result = db
    .prepare("UPDATE users SET inactivity_warning_reserved_at = NULL WHERE id = ? AND inactivity_warning_sent_at IS NULL")
    .run(userId);
  return result.changes === 1;
}

/// @brief Lists reservations that were never completed or cleared.
/// @param db Open SQLite database handle.
/// @param olderThan Epoch milliseconds; reservations made before this are stale.
/// @return Ids of users with a stale reservation.
export function listStaleReservationIds(db: DatabaseSync, olderThan: number): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM users WHERE deactivated_at IS NOT NULL AND inactivity_warning_sent_at IS NULL
         AND inactivity_warning_reserved_at IS NOT NULL AND inactivity_warning_reserved_at < ?`,
    )
    .all(olderThan) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/// @brief Lists users whose warned deadline has passed.
/// @param db Open SQLite database handle.
/// @param now Current epoch milliseconds.
/// @return Ids of deactivated, warned users with deletion_due_at at or before now.
export function listDeletionDueIds(db: DatabaseSync, now: number): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM users WHERE deactivated_at IS NOT NULL AND inactivity_warning_sent_at IS NOT NULL
         AND deletion_due_at IS NOT NULL AND deletion_due_at <= ? ORDER BY deletion_due_at ASC, id ASC`,
    )
    .all(now) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/// @brief Stores a completed sign-in and clears any inactivity state.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param now Current epoch milliseconds.
/// @return Whether a deactivated account was kept because of this sign-in.
export function recordSuccessfulSignin(db: DatabaseSync, userId: string, now: number): SigninRecord {
  return withDbTransaction(db, () => {
    const row = db.prepare("SELECT deactivated_at FROM users WHERE id = ? AND status = 'active'").get(userId) as
      | { deactivated_at: number | null }
      | undefined;
    if (!row) return { reactivated: false };
    db.prepare(
      `UPDATE users SET last_successful_signin_at = ?, deactivated_at = NULL,
         inactivity_warning_reserved_at = NULL, inactivity_warning_sent_at = NULL,
         deletion_due_at = NULL, updated_at = ? WHERE id = ?`,
    ).run(now, now, userId);
    return { reactivated: row.deactivated_at !== null };
  });
}
