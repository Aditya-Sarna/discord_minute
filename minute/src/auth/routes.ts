import type { FastifyInstance, FastifyReply } from "fastify";
import { log } from "../logger.js";
import {
  DEVICE_COOKIE_NAME,
  clearCookieOptions,
  deviceCookieOptions,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from "./device.js";
import { AuthError, formatAuthError } from "./errors.js";
import { getOtpChallengeById } from "./challenges.js";
import { loginWithPassword, verifyLoginOtp } from "./login-flow.js";
import { confirmAccountDeletion, requestAccountDeletion } from "./delete-account-flow.js";
import { resendOtpChallenge } from "./otp-resend-flow.js";
import {
  deleteAccountRequestSchema,
  loginSchema,
  oauthCallbackSchema,
  oauthProviderSchema,
  parseWithSchema,
  resendOtpSchema,
  signupSchema,
  updateUsernameSchema,
  verifyOtpSchema,
} from "./schemas.js";
import { logoutSession, requireSession } from "./session-flow.js";
import { listUserDevices } from "./devices-flow.js";
import { signupWithEmailPassword, verifySignupOtp } from "./signup-flow.js";
import { assertValidUsername } from "./username.js";
import { updateUsername } from "./users.js";
import type { AuthDeps, AuthenticatedResult } from "./types.js";

function setAuthCookies(
  reply: FastifyReply,
  deps: AuthDeps,
  auth: AuthenticatedResult,
): void {
  reply.setCookie(
    SESSION_COOKIE_NAME,
    auth.sessionToken,
    sessionCookieOptions(deps.config, auth.maxAgeSeconds),
  );
  reply.setCookie(DEVICE_COOKIE_NAME, auth.deviceId, deviceCookieOptions(deps.config));
}

/// @brief Registers authentication HTTP endpoints and scoped error formatting on Fastify.
/// @param app Encapsulated Fastify instance for auth routes.
/// @param deps Injected authentication dependencies.
export function registerAuthRoutes(app: FastifyInstance, deps: AuthDeps): void {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AuthError) {
      return reply.code(err.status).send(formatAuthError(err));
    }
    log.error(
      {
        event: "auth.error.unhandled",
        requestId: req.id,
        errName: err instanceof Error ? err.name : "UnknownError",
      },
      "unhandled auth error",
    );
    return reply.code(500).send({
      error: { code: "INTERNAL_ERROR", message: "Unexpected authentication error." },
    });
  });

  app.post("/auth/signup", async (req, reply) => {
    const input = parseWithSchema(signupSchema, req.body);
    const challenge = await signupWithEmailPassword(deps, input, req.ip, req.id);
    return reply.code(201).send(challenge);
  });

  app.post("/auth/signup/verify", async (req, reply) => {
    const input = parseWithSchema(verifyOtpSchema, req.body);
    const result = await verifySignupOtp(deps, input, req.cookies?.[DEVICE_COOKIE_NAME], req.id);
    setAuthCookies(reply, deps, result);
    return reply.code(200).send({ user: result.user });
  });

  app.post("/auth/otp/resend", async (req, reply) => {
    const input = parseWithSchema(resendOtpSchema, req.body);
    const existing = getOtpChallengeById(deps.db, input.challengeId);
    if (existing?.purpose === "delete") {
      const { user } = requireSession(deps, req, reply);
      if (existing.userId !== user.id) {
        throw new AuthError("OTP_INVALID", "Invalid verification code.");
      }
    }
    const challenge = await resendOtpChallenge(deps, input.challengeId, req.id);
    return reply.code(200).send(challenge);
  });

  app.post("/auth/login", async (req, reply) => {
    const input = parseWithSchema(loginSchema, req.body);
    const challenge = await loginWithPassword(deps, input, req.ip, req.id);
    return reply.code(200).send({ challengeId: challenge.challengeId });
  });

  app.post("/auth/login/verify", async (req, reply) => {
    const input = parseWithSchema(verifyOtpSchema, req.body);
    const result = await verifyLoginOtp(deps, input, req.cookies?.[DEVICE_COOKIE_NAME], req.id);
    setAuthCookies(reply, deps, result);
    return reply.code(200).send({ user: result.user });
  });

  app.post("/auth/delete/request", async (req, reply) => {
    const input = parseWithSchema(deleteAccountRequestSchema, req.body);
    const { user } = requireSession(deps, req, reply);
    const challenge = await requestAccountDeletion(deps, user.id, input.currentPassword, req.ip, req.id);
    return reply.code(200).send(challenge);
  });

  app.post("/auth/delete/verify", async (req, reply) => {
    const input = parseWithSchema(verifyOtpSchema, req.body);
    const { user } = requireSession(deps, req, reply);
    confirmAccountDeletion(deps, user.id, input.challengeId, input.code, req.id);
    const options = clearCookieOptions(deps.config);
    reply.clearCookie(SESSION_COOKIE_NAME, options);
    reply.clearCookie(DEVICE_COOKIE_NAME, options);
    return reply.code(200).send({ ok: true });
  });

  app.post("/auth/logout", async (req, reply) => {
    logoutSession(deps, req, reply);
    return reply.code(200).send({ ok: true });
  });

  app.get("/auth/me", async (req, reply) => {
    const { user } = requireSession(deps, req, reply);
    return reply.code(200).send({
      user: { id: user.id, username: user.username, email: user.email },
    });
  });

  app.get("/auth/devices", async (req, reply) => {
    const { user, session } = requireSession(deps, req, reply);
    return reply.code(200).send({
      devices: listUserDevices(deps, user.id, session.deviceId),
    });
  });
  app.patch("/auth/me/username", async (req, reply) => {
    const input = parseWithSchema(updateUsernameSchema, req.body);
    const { user } = requireSession(deps, req, reply);
    const username = assertValidUsername(input.username);
    const updated = updateUsername(deps.db, user.id, username, deps.now());
    return reply.code(200).send({
      user: { id: updated.id, username: updated.username, email: updated.email },
    });
  });

  app.get("/auth/oauth/:provider/start", async (req, reply) => {
    const provider = parseWithSchema(oauthProviderSchema, (req.params as { provider?: unknown }).provider);
    const configured = provider === "google"
      ? Boolean(deps.config.googleClientId && deps.config.googleClientSecret)
      : Boolean(deps.config.githubClientId && deps.config.githubClientSecret);
    if (configured) throw new AuthError("OAUTH_FAILED", "OAuth sign-in is not available yet.");
    throw new AuthError("NOT_CONFIGURED", "This sign-in provider is not configured.");
  });

  app.get("/auth/oauth/:provider/callback", async (req, reply) => {
    const provider = parseWithSchema(oauthProviderSchema, (req.params as { provider?: unknown }).provider);
    parseWithSchema(oauthCallbackSchema, req.query);
    const configured = provider === "google"
      ? Boolean(deps.config.googleClientId && deps.config.googleClientSecret)
      : Boolean(deps.config.githubClientId && deps.config.githubClientSecret);
    if (configured) throw new AuthError("OAUTH_FAILED", "OAuth sign-in is not available yet.");
    throw new AuthError("NOT_CONFIGURED", "This sign-in provider is not configured.");
  });
}
