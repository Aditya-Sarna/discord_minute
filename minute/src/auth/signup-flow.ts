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
  deletePendingUser,
  type AuthUser,
} from "./users.js";
import { assertValidUsername, generateDefaultUsername } from "./username.js";

const MAX_USERNAME_RETRIES = 5;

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
  requestedUsername?: string,
): AuthUser {
  const userId = deps.randomBytes(16).toString("base64url");
  const now = deps.now();

  if (requestedUsername !== undefined) {
    const valid = assertValidUsername(requestedUsername);
    return createPendingUserWithCredential(deps.db, {
      id: userId,
      username: valid,
      email,
      passwordHash,
      now,
    });
  }

  for (let attempt = 0; attempt < MAX_USERNAME_RETRIES; attempt++) {
    const candidate = generateDefaultUsername(deps.randomInt);
    try {
      return createPendingUserWithCredential(deps.db, {
        id: userId,
        username: candidate,
        email,
        passwordHash,
        now,
      });
    } catch (err: unknown) {
      if (err instanceof AuthError && err.code === "USERNAME_TAKEN") {
        continue;
      }
      throw err;
    }
  }
  throw new AuthError("INTERNAL_ERROR", "Could not allocate a unique default username.");
}

/// @brief Creates a pending user, stores Argon2id credentials, and emails a signup OTP code.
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
  assertPasswordRules(input.password);
  await checkPasswordBreach(deps, input.password, requestId);

  const passwordHash = await hashPassword(input.password);
  const user = insertPendingUser(deps, email, passwordHash, input.username);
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
  const user = activateUserEmail(deps.db, challenge.userId, deps.now());
  if (!user) {
    throw new AuthError("OTP_INVALID", "Invalid verification code.");
  }
  return createAuthenticatedSession(deps, user, deviceIdFromCookie, requestId);
}
