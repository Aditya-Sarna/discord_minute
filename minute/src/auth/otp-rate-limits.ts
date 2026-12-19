import type { DatabaseSync } from "node:sqlite";
import { otpRateLimitKey } from "./otp.js";
import { withDbTransaction } from "./tx.js";

const HOUR_MS = 60 * 60 * 1000;

/// @brief Consumes one hourly OTP send token in rate_events using a namespaced key.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param maxPerHour Maximum OTP emails permitted per user per hour.
/// @param now Current epoch timestamp in milliseconds.
/// @return True if within quota and recorded, false if hourly cap is reached.
export function consumeOtpRateToken(db: DatabaseSync, userId: string, maxPerHour: number, now: number): boolean {
  const key = otpRateLimitKey(userId);
  const cutoff = now - HOUR_MS;
  return withDbTransaction(db, () => {
    db.prepare("DELETE FROM rate_events WHERE key = ? AND ts < ?").run(key, cutoff);
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND ts >= ?")
      .get(key, cutoff) as { n: number };
    if (row.n >= maxPerHour) return false;
    db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").run(key, now);
    return true;
  });
}
