import type { FastifyReply, FastifyRequest } from "fastify";
import { log } from "../logger.js";
import {
  clearCookieOptions,
  DEVICE_COOKIE_NAME,
  generateDeviceId,
  generateSessionToken,
  hashSessionToken,
  SESSION_COOKIE_NAME,
} from "./device.js";
import { renderDeviceEvictedEmail } from "./email-templates.js";
import { AuthError } from "./errors.js";
import {
  createSessionWithDeviceLimit,
  findSessionByTokenHash,
  type AuthSession,
} from "./sessions.js";
import { recordSuccessfulSignin } from "./inactivity-store.js";
import { sessionExpiredError, sessionLimitsMs } from "./session-limits.js";
import { revokeSessionByTokenHash, touchSessionLastSeen } from "./session-writes.js";
import type { AuthDeps, AuthenticatedResult } from "./types.js";
import type { AuthUser } from "./users.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/// @brief Authenticated request context returned by requireSession.
export type VerifiedSessionContext = { user: AuthUser; session: AuthSession };

/// @brief Creates an authenticated session, enforces the device limit, and emails on eviction.
/// @param deps Injected authentication dependencies.
/// @param user Authenticated active user.
/// @param deviceIdFromCookie Existing device cookie value if present.
/// @param requestId Request correlation identifier for structured logs.
/// @return Public user profile and raw cookie values to set on the HTTP response.
export async function createAuthenticatedSession(
  deps: AuthDeps,
  user: AuthUser,
  deviceIdFromCookie: string | undefined,
  requestId: string,
): Promise<AuthenticatedResult> {
  if (!user.username) throw new AuthError("OTP_INVALID", "Invalid verification code.");
  const now = deps.now();
  const deviceId =
    deviceIdFromCookie && /^[A-Za-z0-9_-]{22}$/.test(deviceIdFromCookie)
      ? deviceIdFromCookie
      : generateDeviceId(deps.randomBytes);
  const sessionToken = generateSessionToken(deps.randomBytes);
  const { evictedSession } = createSessionWithDeviceLimit(deps.db, {
    idHash: hashSessionToken(sessionToken),
    userId: user.id,
    deviceId,
    maxDevices: deps.config.maxDevices,
    limitMode: deps.config.deviceLimitMode,
    now,
    ...sessionLimitsMs(deps.config),
  });

  if (evictedSession) {
    log.info({ event: "auth.session.evicted", requestId, userId: user.id }, "session evicted");
    const mail = renderDeviceEvictedEmail();
    try {
      await deps.emailSender.send(user.email, mail.subject, mail.textBody, mail.htmlBody);
    } catch (err: unknown) {
      log.warn(
        {
          event: "auth.session.eviction_notice_failed",
          requestId,
          userId: user.id,
          errName: err instanceof Error ? err.name : "UnknownError",
        },
        "session eviction notice failed",
      );
    }
  }
  const signin = recordSuccessfulSignin(deps.db, user.id, now);
  if (signin.reactivated) {
    log.info({ event: "auth.inactive.reactivated", requestId, userId: user.id }, "inactive account kept");
  }
  log.info({ event: "auth.session.created", requestId, userId: user.id }, "session created");
  return {
    user: { id: user.id, username: user.username, email: user.email },
    sessionToken,
    deviceId,
    maxAgeSeconds: deps.config.maxSessionDays * 24 * 60 * 60,
  };
}

/// @brief Validates the session cookie and enforces revocation, max-age, and idle timeouts.
/// @param deps Injected authentication dependencies.
/// @param req Fastify request containing cookies.
/// @param reply Fastify reply used to clear expired or revoked session cookies.
/// @return Verified user and session record.
/// @throws AuthError with SESSION_REQUIRED, SESSION_REVOKED, or SESSION_EXPIRED.
export function requireSession(deps: AuthDeps, req: FastifyRequest, reply: FastifyReply): VerifiedSessionContext {
  const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (!rawToken) throw new AuthError("SESSION_REQUIRED", "Authentication required.");

  const found = findSessionByTokenHash(deps.db, hashSessionToken(rawToken));
  if (!found || found.user.status !== "active") {
    throw new AuthError("SESSION_REQUIRED", "Authentication required.");
  }

  const { session, user } = found;
  if (!user.username) throw new AuthError("SESSION_REQUIRED", "Authentication required.");
  const now = deps.now();
  if (session.revokedAt !== null) {
    reply.clearCookie(SESSION_COOKIE_NAME, clearCookieOptions(deps.config));
    if (session.revokedReason === "idle" || session.revokedReason === "max_age") {
      throw sessionExpiredError(session.revokedReason, deps.config.idleTimeoutDays);
    }
    if (session.revokedReason === "device_limit") {
      throw new AuthError(
        "SESSION_REVOKED",
        "This device was signed out because your account was signed in on another device.",
        "device_limit",
      );
    }
    throw new AuthError("SESSION_REVOKED", "Your session is no longer active.", "logout");
  }
  if (now - session.createdAt > deps.config.maxSessionDays * DAY_MS) {
    revokeSessionByTokenHash(deps.db, session.idHash, "max_age", now);
    reply.clearCookie(SESSION_COOKIE_NAME, clearCookieOptions(deps.config));
    log.info({ event: "auth.session.revoked", requestId: req.id, userId: user.id }, "max age");
    throw sessionExpiredError("max_age", deps.config.idleTimeoutDays);
  }
  if (now - session.lastSeenAt > deps.config.idleTimeoutDays * DAY_MS) {
    revokeSessionByTokenHash(deps.db, session.idHash, "idle", now);
    reply.clearCookie(SESSION_COOKIE_NAME, clearCookieOptions(deps.config));
    log.info({ event: "auth.session.revoked", requestId: req.id, userId: user.id }, "idle");
    throw sessionExpiredError("idle", deps.config.idleTimeoutDays);
  }
  if (now - session.lastSeenAt >= HOUR_MS) {
    touchSessionLastSeen(deps.db, session.idHash, now);
  }
  return { user, session };
}

/// @brief Revokes the current session (if any) and clears session and device cookies.
/// @param deps Injected authentication dependencies.
/// @param req Fastify request containing cookies.
/// @param reply Fastify reply used to clear cookies.
export function logoutSession(deps: AuthDeps, req: FastifyRequest, reply: FastifyReply): void {
  const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (rawToken) {
    const idHash = hashSessionToken(rawToken);
    const found = findSessionByTokenHash(deps.db, idHash);
    if (found && revokeSessionByTokenHash(deps.db, idHash, "logout", deps.now())) {
      log.info({ event: "auth.session.revoked", requestId: req.id, userId: found.user.id }, "logout");
    }
  }
  const clearOpts = clearCookieOptions(deps.config);
  reply.clearCookie(SESSION_COOKIE_NAME, clearOpts);
  reply.clearCookie(DEVICE_COOKIE_NAME, clearOpts);
}
