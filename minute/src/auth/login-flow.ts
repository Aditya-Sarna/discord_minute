import { log } from "../logger.js";
import { AuthError } from "./errors.js";
import { issueOtpChallenge, verifyChallengeCode } from "./otp-flow.js";
import { verifyPassword } from "./password.js";
import { consumeAuthRequest } from "./request-limits.js";
import type { LoginInput, VerifyOtpInput } from "./schemas.js";
import { createAuthenticatedSession } from "./session-flow.js";
import type { AuthDeps, AuthenticatedResult, ChallengeIssued } from "./types.js";
import { findLoginCandidateByIdentifier, findUserById } from "./users.js";

const DUMMY_ARGON2_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/// @brief Validates username/password and sends a fresh login OTP challenge without opening a session.
/// @param deps Injected authentication dependencies.
/// @param input Validated login credentials payload.
/// @param requestId Request correlation identifier for structured logs.
/// @return Issued login OTP challenge metadata.
/// @throws AuthError with INVALID_CREDENTIALS for unknown, pending, or wrong-password attempts.
export async function loginWithPassword(
  deps: AuthDeps,
  input: LoginInput,
  ip: string,
  requestId: string,
): Promise<ChallengeIssued> {
  const candidate = findLoginCandidateByIdentifier(deps.db, input.identifier);
  if (!consumeAuthRequest(deps.db, "login", ip, deps.now(), candidate?.user.id ?? input.identifier)) {
    throw new AuthError("AUTH_RATE_LIMITED", "Too many login attempts. Try again later.");
  }
  if (!candidate) {
    await verifyPassword(DUMMY_ARGON2_HASH, input.password);
    log.warn({ event: "auth.login.failed", requestId }, "login failed");
    throw new AuthError("INVALID_CREDENTIALS", "Invalid username or password.");
  }

  const valid = await verifyPassword(candidate.passwordHash, input.password);
  if (!valid || candidate.user.status !== "active") {
    log.warn(
      { event: "auth.login.failed", requestId, userId: candidate.user.id },
      "login failed",
    );
    throw new AuthError("INVALID_CREDENTIALS", "Invalid username or password.");
  }

  return issueOtpChallenge(deps, candidate.user.id, candidate.user.email, "login", requestId);
}

/// @brief Verifies a login OTP code and opens an authenticated session.
/// @param deps Injected authentication dependencies.
/// @param input Validated OTP verification payload.
/// @param deviceIdFromCookie Optional existing device cookie identifier.
/// @param requestId Request correlation identifier for structured logs.
/// @return Public user profile and session token bundle.
export async function verifyLoginOtp(
  deps: AuthDeps,
  input: VerifyOtpInput,
  deviceIdFromCookie: string | undefined,
  requestId: string,
): Promise<AuthenticatedResult> {
  const challenge = verifyChallengeCode(deps, input.challengeId, input.code, "login", requestId);
  const user = findUserById(deps.db, challenge.userId);
  if (!user || user.status !== "active") {
    throw new AuthError("OTP_INVALID", "Invalid verification code.");
  }
  return createAuthenticatedSession(deps, user, deviceIdFromCookie, requestId);
}
