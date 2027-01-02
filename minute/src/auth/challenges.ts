import type { DatabaseSync } from "node:sqlite";

/// @brief Allowed OTP challenge purposes.
export type OtpPurpose = "signup" | "login" | "reset" | "delete";

/// @brief Persisted OTP challenge record.
export type OtpChallenge = {
  id: string;
  userId: string;
  purpose: OtpPurpose;
  codeHmac: string;
  expiresAt: number;
  attempts: number;
  maxAttempts: number;
  consumedAt: number | null;
  createdAt: number;
  lastSentAt: number;
};

/// @brief Parameters for creating a new OTP challenge row.
export type CreateOtpChallengeInput = {
  id: string;
  userId: string;
  purpose: OtpPurpose;
  codeHmac: string;
  expiresAt: number;
  maxAttempts: number;
  now: number;
};

type ChallengeSqlRow = {
  id: string;
  user_id: string;
  purpose: OtpPurpose;
  code_hmac: string;
  expires_at: number;
  attempts: number;
  max_attempts: number;
  consumed_at: number | null;
  created_at: number;
  last_sent_at: number;
};

function mapChallenge(row: ChallengeSqlRow): OtpChallenge {
  return {
    id: row.id,
    userId: row.user_id,
    purpose: row.purpose,
    codeHmac: row.code_hmac,
    expiresAt: row.expires_at,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
    lastSentAt: row.last_sent_at,
  };
}

/// @brief Inserts a new unconsumed OTP challenge row.
/// @param db Open SQLite database handle.
/// @param input Challenge fields and timestamps.
/// @return Created OtpChallenge record.
export function createOtpChallenge(db: DatabaseSync, input: CreateOtpChallengeInput): OtpChallenge {
  db.prepare(
    `INSERT INTO otp_challenges (id, user_id, purpose, code_hmac, expires_at, attempts, max_attempts, consumed_at, created_at, last_sent_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
  ).run(input.id, input.userId, input.purpose, input.codeHmac, input.expiresAt, input.maxAttempts, input.now, input.now);
  return {
    id: input.id,
    userId: input.userId,
    purpose: input.purpose,
    codeHmac: input.codeHmac,
    expiresAt: input.expiresAt,
    attempts: 0,
    maxAttempts: input.maxAttempts,
    consumedAt: null,
    createdAt: input.now,
    lastSentAt: input.now,
  };
}

/// @brief Loads an OTP challenge by id.
/// @param db Open SQLite database handle.
/// @param id Challenge identifier.
/// @return OtpChallenge if found, otherwise undefined.
export function getOtpChallengeById(db: DatabaseSync, id: string): OtpChallenge | undefined {
  const row = db
    .prepare(
      "SELECT id, user_id, purpose, code_hmac, expires_at, attempts, max_attempts, consumed_at, created_at, last_sent_at FROM otp_challenges WHERE id = ?",
    )
    .get(id) as ChallengeSqlRow | undefined;
  return row ? mapChallenge(row) : undefined;
}

/// @brief Deletes a challenge whose email could not be delivered.
/// @param db Open SQLite database handle.
/// @param id Challenge identifier.
export function deleteOtpChallenge(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM otp_challenges WHERE id = ? AND consumed_at IS NULL").run(id);
}

/// @brief Atomically consumes an OTP challenge if unconsumed, unexpired, and within attempt budget.
/// @param db Open SQLite database handle.
/// @param id Challenge identifier.
/// @param now Current epoch timestamp in milliseconds.
/// @return True when exactly one row was marked consumed, false otherwise.
export function consumeOtpChallenge(db: DatabaseSync, id: string, now: number): boolean {
  const result = db
    .prepare(
      "UPDATE otp_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND attempts < max_attempts",
    )
    .run(now, id, now);
  return result.changes === 1;
}

/// @brief Increments the failed verification attempt counter for an active challenge.
/// @param db Open SQLite database handle.
/// @param id Challenge identifier.
/// @return Updated attempt count, or undefined if the challenge does not exist.
export function incrementOtpAttempts(db: DatabaseSync, id: string): number | undefined {
  db.prepare("UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ? AND consumed_at IS NULL").run(id);
  const row = db.prepare("SELECT attempts FROM otp_challenges WHERE id = ?").get(id) as { attempts: number } | undefined;
  return row?.attempts;
}
