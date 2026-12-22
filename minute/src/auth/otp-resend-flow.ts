import { log } from "../logger.js";
import { getOtpChallengeById } from "./challenges.js";
import { renderOtpEmail } from "./email-templates.js";
import { AuthError } from "./errors.js";
import { generateOtpCode, hashOtpCode } from "./otp.js";
import { consumeOtpRateToken } from "./otp-rate-limits.js";
import { refreshOtpChallenge, restoreOtpChallenge } from "./otp-resend-store.js";
import type { AuthDeps, ChallengeIssued } from "./types.js";
import { findUserById } from "./users.js";

const MINUTE_MS = 60 * 1000;
const SECOND_MS = 1000;

/// @brief Resends an OTP for a usable challenge after enforcing resend limits.
/// @param deps Injected authentication dependencies.
/// @param challengeId Existing challenge identifier.
/// @param requestId Request correlation identifier for structured logs.
/// @return Updated challenge id and expiration timestamp.
/// @throws AuthError on cooldown, hourly cap, or unusable challenge.
export async function resendOtpChallenge(
  deps: AuthDeps,
  challengeId: string,
  requestId: string,
): Promise<ChallengeIssued> {
  const now = deps.now();
  const challenge = getOtpChallengeById(deps.db, challengeId);
  if (!challenge || challenge.consumedAt !== null) {
    throw new AuthError("OTP_INVALID", "Invalid verification code.");
  }
  if (challenge.expiresAt <= now) {
    throw new AuthError("OTP_EXPIRED", "This verification code has expired.");
  }
  if (challenge.attempts >= challenge.maxAttempts) {
    throw new AuthError("OTP_ATTEMPTS_EXCEEDED", "Too many failed attempts. Request a new code.");
  }
  if (now - challenge.lastSentAt < deps.config.otpResendCooldownSeconds * SECOND_MS) {
    throw new AuthError("OTP_COOLDOWN", "Please wait before requesting another code.");
  }
  if (!consumeOtpRateToken(deps.db, challenge.userId, deps.config.otpResendsPerHour, now)) {
    throw new AuthError("OTP_RATE_LIMITED", "Too many verification emails requested. Try again later.");
  }

  const user = findUserById(deps.db, challenge.userId);
  if (!user) throw new AuthError("OTP_INVALID", "Invalid verification code.");
  const code = generateOtpCode(deps.randomInt);
  const expiresAt = now + deps.config.otpTtlMinutes * MINUTE_MS;
  const codeHmac = hashOtpCode(deps.config.otpSecret, challenge.id, code);
  if (!refreshOtpChallenge(deps.db, challenge.id, codeHmac, expiresAt, now)) {
    throw new AuthError("OTP_CONSUMED", "This verification code has already been used.");
  }

  const mail = renderOtpEmail(challenge.purpose, code, deps.config.otpTtlMinutes);
  try {
    await deps.emailSender.send(user.email, mail.subject, mail.textBody, mail.htmlBody);
  } catch (err: unknown) {
    restoreOtpChallenge(
      deps.db,
      challenge.id,
      challenge.codeHmac,
      challenge.expiresAt,
      challenge.attempts,
      challenge.lastSentAt,
    );
    if (err instanceof AuthError && err.code === "EMAIL_SEND_FAILED") throw err;
    throw new AuthError("EMAIL_SEND_FAILED", "Could not deliver verification email.");
  }
  log.info({ event: "auth.otp.sent", requestId, userId: user.id, purpose: challenge.purpose }, "otp resent");
  return { challengeId: challenge.id, expiresAt };
}
