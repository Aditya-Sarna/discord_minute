import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { withDbTransaction } from "./tx.js";

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;
const LOGIN_MAX = 10;
const SIGNUP_MAX = 10;

/// @brief Authentication request limit categories stored in rate_events.
export type AuthRequestKind = "login" | "signup" | "delete";

/// @brief Records an authentication request unless its source has exceeded its limit.
/// @param db Open SQLite connection containing rate_events.
/// @param kind Request category to limit.
/// @param ip Request IP address, stored only as a SHA-256 digest.
/// @param now Current epoch timestamp in milliseconds.
/// @return True when the request is within the configured category limit.
export function consumeAuthRequest(
  db: DatabaseSync,
  kind: AuthRequestKind,
  ip: string,
  now: number,
  accountIdentifier?: string,
): boolean {
  const isLoginLike = kind === "login" || kind === "delete";
  const windowMs = isLoginLike ? LOGIN_WINDOW_MS : SIGNUP_WINDOW_MS;
  const maxRequests = isLoginLike ? LOGIN_MAX : SIGNUP_MAX;
  const keys = [`auth:${kind}:ip:${createHash("sha256").update(ip).digest("hex")}`];
  if (isLoginLike && accountIdentifier) {
    keys.push(`auth:${kind}:account:${createHash("sha256").update(accountIdentifier.trim().toLowerCase()).digest("hex")}`);
  }
  const cutoff = now - windowMs;

  return withDbTransaction(db, () => {
    for (const key of keys) {
      db.prepare("DELETE FROM rate_events WHERE key = ? AND ts < ?").run(key, cutoff);
      const row = db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND ts >= ?").get(key, cutoff) as { n: number };
      if (row.n >= (key.includes(":account:") ? 5 : maxRequests)) return false;
    }
    for (const key of keys) db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").run(key, now);
    return true;
  });
}
