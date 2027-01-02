import { log } from "../logger.js";
import {
  consumeOtpChallenge,
  createOtpChallenge,
  deleteOtpChallenge,
  getOtpChallengeById,
  incrementOtpAttempts,
  type OtpChallenge,
  type OtpPurpose,
} from "./challenges.js";
import { renderOtpEmail } from "./email-templates.js";
import { AuthError } from "./errors.js";
import { generateOtpCode, hashOtpCode, verifyOtpCodeHmac } from "./otp.js";
import { consumeOtpRateToken } from "./otp-rate-limits.js";
import { withDbTransaction } from "./tx.js";
import type { AuthDeps, ChallengeIssued } from "./types.js";

const MINUTE_MS = 60 * 1000;

function assertChallengeUsable(
  challenge: OtpChallenge | undefined,
  expectedPurpose: OtpPurpose | undefined,
  now: number,
): OtpChallenge {
  if (!challenge || (expectedPurpose && challenge.purpose !== expectedPurpose)) {
    throw new AuthError("OTP_INVALID", "Invalid verification code.");
  }
  if (challenge.consumedAt !== null) {
    throw new AuthError("OTP_CONSUMED", "This verification code has already been used.");
  }
  if (challenge.expiresAt <= now) {
    throw new AuthError("OTP_EXPIRED", "This verification code has expired.");
  }
  if (challenge.attempts >= challenge.maxAttempts) {
    throw new AuthError("OTP_ATTEMPTS_EXCEEDED", "Too many failed attempts. Request a new code.");
  }
  return challenge;
}

/// @brief Issues a fresh OTP challenge, enforces hourly user rate limits, and emails the code.
/// @param deps Injected authentication dependencies.
/// @param userId Owning user identifier.
/// @param email Normalized recipient email address.
/// @param purpose Purpose of the challenge ("signup", "login", "reset", or "delete").
/// @param requestId Request correlation identifier for structured logs.
/// @param maxAttempts Optional purpose-specific failed-attempt cap; existing flows use config default.
/// @param afterEmailSent Optional state update executed transactionally after successful email delivery.
/// @return Issued challenge id and expiration timestamp.
/// @throws AuthError with OTP_RATE_LIMITED when hourly send limit is exceeded.
export async function issueOtpChallenge(
  deps: AuthDeps,
  userId: string,
  email: string,
  purpose: OtpPurpose,
  requestId: string,
  maxAttempts = deps.config.otpMaxAttempts,
  afterEmailSent?: (challengeId: string) => void,
): Promise<ChallengeIssued> {
  const now = deps.now();
  if (!consumeOtpRateToken(deps.db, userId, deps.config.otpResendsPerHour, now)) {
    throw new AuthError("OTP_RATE_LIMITED", "Too many verification emails requested. Try again later.");
  }
  const challengeId = deps.randomBytes(16).toString("base64url");
  const code = generateOtpCode(deps.randomInt);
  const expiresAt = now + deps.config.otpTtlMinutes * MINUTE_MS;
  createOtpChallenge(deps.db, {
    id: challengeId,
    userId,
    purpose,
    codeHmac: hashOtpCode(deps.config.otpSecret, challengeId, code),
    expiresAt,
    maxAttempts,
    now,
  });
  const mail = renderOtpEmail(purpose, code, deps.config.otpTtlMinutes);
  try {
    await deps.emailSender.send(email, mail.subject, mail.textBody, mail.htmlBody);
  } catch (err: unknown) {
    deleteOtpChallenge(deps.db, challengeId);
    if (err instanceof AuthError && err.code === "EMAIL_SEND_FAILED") throw err;
    throw new AuthError("EMAIL_SEND_FAILED", "Could not deliver verification email.");
  }
  try {
    if (afterEmailSent) {
      withDbTransaction(deps.db, () => afterEmailSent(challengeId));
    }
  } catch (err: unknown) {
    // Retain the previous challenge if the post-delivery account update fails.
    deleteOtpChallenge(deps.db, challengeId);
    throw err;
  }
  log.info({ event: "auth.otp.sent", requestId, userId, purpose }, "otp sent");
  return { challengeId, expiresAt };
}

/// @brief Verifies and atomically consumes an OTP challenge for a specific purpose.
/// @param deps Injected authentication dependencies.
/// @param challengeId Challenge identifier.
/// @param code Six-digit candidate code.
/// @param expectedPurpose Expected challenge purpose for this verification flow.
/// @param requestId Request correlation identifier for structured logs.
/// @return Consumed OtpChallenge record.
/// @throws AuthError when code is wrong, expired, already used, or attempt-exhausted.
export function verifyChallengeCode(
  deps: AuthDeps,
  challengeId: string,
  code: string,
  expectedPurpose: OtpPurpose,
  requestId: string,
): OtpChallenge {
  const now = deps.now();
  const challenge = assertChallengeUsable(getOtpChallengeById(deps.db, challengeId), expectedPurpose, now);

  if (!verifyOtpCodeHmac(deps.config.otpSecret, challenge.id, code, challenge.codeHmac)) {
    const attempts = incrementOtpAttempts(deps.db, challenge.id) ?? challenge.attempts + 1;
    log.warn({ event: "auth.otp.failed", requestId, userId: challenge.userId, purpose: expectedPurpose }, "otp failed");
    if (attempts >= challenge.maxAttempts) {
      throw new AuthError("OTP_ATTEMPTS_EXCEEDED", "Too many failed attempts. Request a new code.");
    }
    const remaining = challenge.maxAttempts - attempts;
    throw new AuthError(
      "OTP_INVALID",
      `Invalid verification code. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`,
    );
  }

  if (!consumeOtpChallenge(deps.db, challenge.id, now)) {
    assertChallengeUsable(getOtpChallengeById(deps.db, challenge.id), expectedPurpose, now);
    throw new AuthError("OTP_CONSUMED", "This verification code has already been used.");
  }
  log.info({ event: "auth.otp.verified", requestId, userId: challenge.userId, purpose: expectedPurpose }, "otp verified");
  return challenge;
}
