import { normalizeEmail } from "../identity.js";
import { log } from "../logger.js";
import { AuthError } from "./errors.js";
import { issueOtpChallenge, verifyChallengeCode } from "./otp-flow.js";
import { hashPassword } from "./password.js";
import { assertPasswordRules } from "./password-rules.js";
import { consumeAuthRequest } from "./request-limits.js";
import type { SignupInput, VerifyOtpInput } from "./schemas.js";
import { createAuthenticatedSession } from "./session-flow.js";
import type { AuthDeps, AuthenticatedResult, ChallengeIssued } from "./types.js";
import {
  activateUserEmail,
  createPendingUserWithCredential,
  deleteExpiredPendingUsers,
  deletePendingUser,
  findUserByEmail,
  replacePendingUserPassword,
  type AuthUser,
} from "./users.js";
import { generateDefaultUsername } from "./username.js";

async function checkPasswordBreach(deps: AuthDeps, password: string, requestId: string): Promise<void> {
  if (!deps.config.hibpEnabled) return;
  let breached = false;
  try {
    breached = await deps.breachChecker.isBreached(password);
  } catch {
    log.warn(
      { event: "auth.password.breach_check_unavailable", requestId },
      "breach check unavailable",
    );
    if (!deps.config.breachFailOpen) {
      throw new AuthError("INTERNAL_ERROR", "Unable to verify password safety right now.");
    }
    return;
  }
  if (breached) {
    throw new AuthError(
      "PASSWORD_BREACHED",
      "This password has appeared in a known data breach. Choose a different password.",
    );
  }
}

function insertPendingUser(
  deps: AuthDeps,
  email: string,
  passwordHash: string,
): AuthUser {
  const userId = deps.randomBytes(16).toString("base64url");
  const now = deps.now();

  return createPendingUserWithCredential(deps.db, { id: userId, email, passwordHash, now });
}

async function respondToExistingSignup(
  deps: AuthDeps,
  email: string,
): Promise<ChallengeIssued> {
  const message =
    "A signup was requested for this address. If this was you, use your existing account or contact support.";
  await deps.emailSender.send(
    email,
    "Minute signup request",
    message,
    `<p>${message}</p>`,
  );
  return {
    challengeId: deps.randomBytes(24).toString("base64url"),
    expiresAt: deps.now() + deps.config.otpTtlMinutes * 60_000,
  };
}

/// @brief Creates or refreshes a pending signup, stores Argon2id credentials, and emails a signup OTP code.
/// @param deps Injected authentication dependencies.
/// @param input Validated signup request payload.
/// @param requestId Request correlation identifier for structured logs.
/// @return Issued signup OTP challenge metadata (no session created).
export async function signupWithEmailPassword(
  deps: AuthDeps,
  input: SignupInput,
  ip: string,
  requestId: string,
): Promise<ChallengeIssued> {
  if (!consumeAuthRequest(deps.db, "signup", ip, deps.now())) {
    throw new AuthError("AUTH_RATE_LIMITED", "Too many signup attempts. Try again later.");
  }
  const email = normalizeEmail(input.email);
  deleteExpiredPendingUsers(deps.db, deps.now() - 24 * 60 * 60 * 1000);
  assertPasswordRules(input.password);
  await checkPasswordBreach(deps, input.password, requestId);

  const existingUser = findUserByEmail(deps.db, email);
  if (existingUser?.status === "active") {
    return respondToExistingSignup(deps, email);
  }

  if (existingUser?.status === "pending") {
    const passwordHash = await hashPassword(input.password);
    try {
      return await issueOtpChallenge(
        deps,
        existingUser.id,
        existingUser.email,
        "signup",
        requestId,
        deps.config.otpMaxAttempts,
        (newChallengeId) => {
          const updated = replacePendingUserPassword(
            deps.db,
            existingUser.id,
            passwordHash,
            deps.now(),
            newChallengeId,
          );
          if (!updated) {
            throw new AuthError("EMAIL_TAKEN", "An account with this email already exists.");
          }
        },
      );
    } catch (err: unknown) {
      // Another request may have verified this address while this retry was being prepared.
      // Preserve the same privacy response used for every already-active account.
      if (err instanceof AuthError && err.code === "EMAIL_TAKEN") {
        return respondToExistingSignup(deps, email);
      }
      throw err;
    }
  }

  const passwordHash = await hashPassword(input.password);
  let user: AuthUser;
  try {
    user = insertPendingUser(deps, email, passwordHash);
  } catch (err: unknown) {
    if (err instanceof AuthError && err.code === "EMAIL_TAKEN") {
      return respondToExistingSignup(deps, email);
    }
    throw err;
  }
  log.info({ event: "auth.signup.created", requestId, userId: user.id }, "signup created");

  try {
    return await issueOtpChallenge(deps, user.id, user.email, "signup", requestId);
  } catch (err: unknown) {
    deletePendingUser(deps.db, user.id);
    throw err;
  }
}

/// @brief Verifies a signup OTP code, activates the user, and opens an authenticated session.
/// @param deps Injected authentication dependencies.
/// @param input Validated OTP verification payload.
/// @param deviceIdFromCookie Optional existing device cookie identifier.
/// @param requestId Request correlation identifier for structured logs.
/// @return Public user profile including username and session token bundle.
export async function verifySignupOtp(
  deps: AuthDeps,
  input: VerifyOtpInput,
  deviceIdFromCookie: string | undefined,
  requestId: string,
): Promise<AuthenticatedResult> {
  const challenge = verifyChallengeCode(deps, input.challengeId, input.code, "signup", requestId);
  let user: AuthUser | undefined;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      user = activateUserEmail(deps.db, challenge.userId, deps.now(), generateDefaultUsername(deps.randomInt));
      break;
    } catch (err: unknown) {
      if (!(err instanceof Error) || !err.message.includes("users.username")) throw err;
    }
  }
  if (!user) {
    throw new AuthError("OTP_INVALID", "Invalid verification code.");
  }
  return createAuthenticatedSession(deps, user, deviceIdFromCookie, requestId);
}
