import { AuthError } from "./errors.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/// @brief Session lifetime limits expressed in milliseconds.
export type SessionLimitsMs = { idleTimeoutMs: number; maxSessionMs: number };

/// @brief Converts the configured idle and maximum session days to milliseconds.
/// @param config Settings holding idleTimeoutDays and maxSessionDays.
/// @return The idle timeout and the maximum session age in milliseconds.
export function sessionLimitsMs(config: { idleTimeoutDays: number; maxSessionDays: number }): SessionLimitsMs {
  return { idleTimeoutMs: config.idleTimeoutDays * DAY_MS, maxSessionMs: config.maxSessionDays * DAY_MS };
}

/// @brief Builds the SESSION_EXPIRED error shown for an idle or too old session.
/// @param reason Why the session expired.
/// @param idleTimeoutDays Configured idle timeout, used in the idle message.
/// @return AuthError with code SESSION_EXPIRED and the matching reason.
export function sessionExpiredError(reason: "idle" | "max_age", idleTimeoutDays: number): AuthError {
  if (reason === "max_age") {
    return new AuthError("SESSION_EXPIRED", "For your security, please sign in again.", "max_age");
  }
  return new AuthError("SESSION_EXPIRED", `You were signed out after ${idleTimeoutDays} days of inactivity.`, "idle");
}
