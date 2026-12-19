import type { DatabaseSync } from "node:sqlite";

/// @brief Replaces a challenge HMAC and expiry when resending a verification code.
/// @param db Open SQLite database handle.
/// @param id Challenge identifier.
/// @param codeHmac New HMAC digest.
/// @param expiresAt New expiration epoch timestamp in milliseconds.
/// @param now Current epoch timestamp in milliseconds.
/// @return True when the unconsumed challenge was updated.
export function refreshOtpChallenge(
  db: DatabaseSync,
  id: string,
  codeHmac: string,
  expiresAt: number,
  now: number,
): boolean {
  const result = db
    .prepare(
      "UPDATE otp_challenges SET code_hmac = ?, expires_at = ?, attempts = 0, last_sent_at = ? WHERE id = ? AND consumed_at IS NULL",
    )
    .run(codeHmac, expiresAt, now, id);
  return result.changes === 1;
}

/// @brief Restores the previous challenge state when resend delivery fails.
/// @param db Open SQLite database handle.
/// @param id Challenge identifier.
/// @param codeHmac Previously stored HMAC digest.
/// @param expiresAt Previous expiration epoch timestamp in milliseconds.
/// @param attempts Previous failed attempt count.
/// @param lastSentAt Previous send timestamp in milliseconds.
export function restoreOtpChallenge(
  db: DatabaseSync,
  id: string,
  codeHmac: string,
  expiresAt: number,
  attempts: number,
  lastSentAt: number,
): void {
  db.prepare(
    "UPDATE otp_challenges SET code_hmac = ?, expires_at = ?, attempts = ?, last_sent_at = ? WHERE id = ? AND consumed_at IS NULL",
  ).run(codeHmac, expiresAt, attempts, lastSentAt, id);
}
