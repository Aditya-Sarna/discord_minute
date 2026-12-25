import { createHash } from "node:crypto";
import { log } from "../logger.js";
import { AuthError } from "./errors.js";
import {
  consumeOtpChallenge,
  getOtpChallengeById,
  incrementOtpAttempts,
} from "./challenges.js";
import { issueOtpChallenge } from "./otp-flow.js";
import { verifyOtpCodeHmac, otpRateLimitKey } from "./otp.js";
import { verifyPassword } from "./password.js";
import { consumeAuthRequest } from "./request-limits.js";
import { withDbTransaction } from "./tx.js";
import { findLoginCandidateByIdentifier, findUserById } from "./users.js";
import type { AuthDeps, ChallengeIssued } from "./types.js";

const DELETE_OTP_MAX_ATTEMPTS = 3;

/// @brief Re-authenticates a password account and sends a fresh deletion-purpose OTP.
/// @param deps Injected authentication dependencies.
/// @param userId Authenticated account identifier.
/// @param currentPassword Current plaintext password supplied for re-authentication.
/// @param ip Request IP address, used for the IP-level request limit.
/// @param requestId Request correlation identifier for structured logs.
/// @return New deletion challenge id and expiry timestamp.
/// @throws AuthError when the session/account is invalid, password is wrong, or email delivery fails.

export async function requestAccountDeletion(
  deps: AuthDeps,
  userId: string,
  currentPassword: string,
  ip: string,
  requestId: string,
): Promise<ChallengeIssued> {
  const user = findUserById(deps.db, userId);
  if (!user || user.status !== "active") {
    throw new AuthError("SESSION_REQUIRED", "Authentication required.");
  }

  const candidate = findLoginCandidateByIdentifier(deps.db, user.email);
  if (!candidate || candidate.user.id !== userId) {
    throw new AuthError(
      "NOT_CONFIGURED",
      "Password re-authentication is unavailable for this account. Provider re-authentication is not available yet.",
    );
  }

  if (!consumeAuthRequest(deps.db, "delete", ip, deps.now(), userId)) {
    throw new AuthError(
      "AUTH_RATE_LIMITED",
      "Too many account deletion re-authentication attempts. Try again later.",
    );
  }

  if (!(await verifyPassword(candidate.passwordHash, currentPassword))) {
    throw new AuthError("INVALID_CREDENTIALS", "The current password is incorrect.");
  }

  // Only the newest deletion challenge remains usable for this account.
  deps.db
    .prepare("UPDATE otp_challenges SET consumed_at = ? WHERE user_id = ? AND purpose = 'delete' AND consumed_at IS NULL")
    .run(deps.now(), user.id);

  return issueOtpChallenge(
    deps,
    user.id,
    user.email,
    "delete",
    requestId,
    DELETE_OTP_MAX_ATTEMPTS,
  );
}

/// @brief Verifies a deletion-purpose OTP and removes the account in one SQLite transaction.
/// @param deps Injected authentication dependencies.
/// @param userId Authenticated account identifier.
/// @param challengeId Deletion-specific OTP challenge identifier.
/// @param code Six-digit candidate verification code.
/// @param requestId Request correlation identifier for structured logs.
/// User foreign-key cascades remove credentials, sessions, OTP challenges, and OAuth identities.

export function confirmAccountDeletion(
  deps: AuthDeps,
  userId: string,
  challengeId: string,
  code: string,
  requestId: string,
): void {
  const now = deps.now();
  const challenge = getOtpChallengeById(deps.db, challengeId);

  if (!challenge || challenge.purpose !== "delete" || challenge.userId !== userId) {
    throw new AuthError("OTP_INVALID", "Invalid verification code.");
  }
  if (challenge.consumedAt !== null) {
    throw new AuthError("OTP_CONSUMED", "This verification code has already been used.");
  }
  if (challenge.expiresAt <= now) {
    throw new AuthError("OTP_EXPIRED", "This verification code has expired.");
  }
  if (challenge.attempts >= DELETE_OTP_MAX_ATTEMPTS) {
    throw new AuthError("OTP_ATTEMPTS_EXCEEDED", "Too many failed attempts. Request a new code.");
  }

  if (!verifyOtpCodeHmac(deps.config.otpSecret, challenge.id, code, challenge.codeHmac)) {
    const attempts = incrementOtpAttempts(deps.db, challenge.id) ?? challenge.attempts + 1;
    log.warn(
      { event: "auth.account_delete.otp_failed", requestId, userId },
      "account deletion verification failed",
    );

    if (attempts >= DELETE_OTP_MAX_ATTEMPTS) {
      throw new AuthError("OTP_ATTEMPTS_EXCEEDED", "Too many failed attempts. Request a new code.");
    }

    const remaining = DELETE_OTP_MAX_ATTEMPTS - attempts;
    const suffix = remaining === 1 ? " attempt remaining." : " attempts remaining.";
    throw new AuthError("OTP_INVALID", "Invalid verification code. " + remaining + suffix);
  }

  withDbTransaction(deps.db, () => {
    // Re-read under the write transaction to prevent concurrent verification from
    // consuming a stale challenge or deleting an account after its challenge changed.
    const current = getOtpChallengeById(deps.db, challengeId);
    if (
      !current ||
      current.userId !== userId ||
      current.purpose !== "delete" ||
      current.consumedAt !== null ||
      current.expiresAt <= deps.now() ||
      current.attempts >= DELETE_OTP_MAX_ATTEMPTS ||
      !verifyOtpCodeHmac(deps.config.otpSecret, current.id, code, current.codeHmac)
    ) {
      throw new AuthError("OTP_INVALID", "Invalid verification code.");
    }

    if (!consumeOtpChallenge(deps.db, current.id, deps.now())) {
      throw new AuthError("OTP_CONSUMED", "This verification code has already been used.");
    }

    const deleted = deps.db
      .prepare("DELETE FROM users WHERE id = ? AND status = 'active'")
      .run(userId);
    if (deleted.changes !== 1) {
      throw new AuthError("SESSION_REQUIRED", "Account is no longer available.");
    }

    // rate_events has no user foreign key. Clear only this account's OTP, login,
    // and deletion re-authentication keys; preserve IP limits shared with others.
    const accountKeyHash = createHash("sha256")
      .update(userId.trim().toLowerCase())
      .digest("hex");
    deps.db
      .prepare("DELETE FROM rate_events WHERE key IN (?, ?, ?)")
      .run(
        otpRateLimitKey(userId),
        "auth:login:account:" + accountKeyHash,
        "auth:delete:account:" + accountKeyHash,
      );
  });

  log.info(
    { event: "auth.account_delete.completed", requestId, userId },
    "account deleted",
  );
}
