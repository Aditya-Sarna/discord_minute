import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { otpRateLimitKey } from "./otp.js";
import { withDbTransaction } from "./tx.js";

/// @brief Deletes an account and its per-account rate-limit rows. Shared by every account deletion.
///
/// Must run inside the caller's transaction. Foreign-key cascades remove credentials,
/// sessions, OTP challenges (including unused login and reset codes) and OAuth identities.
/// The username is released because the user row is gone. rate_events has no user
/// foreign key, so only this account's own keys are cleared; IP limits shared with
/// other users are kept.
/// @param db Open SQLite database handle with foreign keys enabled.
/// @param userId User identifier.
/// @return True when an active user row was removed.
export function removeUserAccountRecords(db: DatabaseSync, userId: string): boolean {
  const deleted = db.prepare("DELETE FROM users WHERE id = ? AND status = 'active'").run(userId);
  if (deleted.changes !== 1) return false;
  const accountKeyHash = createHash("sha256").update(userId.trim().toLowerCase()).digest("hex");
  db.prepare("DELETE FROM rate_events WHERE key IN (?, ?, ?)").run(
    otpRateLimitKey(userId),
    "auth:login:account:" + accountKeyHash,
    "auth:delete:account:" + accountKeyHash,
  );
  return true;
}

/// @brief Deletes an inactive account only if it is still past its warned deadline.
///
/// The conditions are checked again inside the transaction, so a user who signed in
/// moments earlier is never deleted.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param now Current epoch milliseconds.
/// @return True when the account was deleted.
export function removeInactiveAccountIfDue(db: DatabaseSync, userId: string, now: number): boolean {
  return withDbTransaction(db, () => {
    const due = db
      .prepare(
        `SELECT 1 FROM users WHERE id = ? AND deactivated_at IS NOT NULL
           AND inactivity_warning_sent_at IS NOT NULL AND deletion_due_at IS NOT NULL AND deletion_due_at <= ?`,
      )
      .get(userId, now);
    if (!due) return false;
    return removeUserAccountRecords(db, userId);
  });
}
