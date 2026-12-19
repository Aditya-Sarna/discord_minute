import { createHash, randomBytes } from "node:crypto";
import type { AuthConfig } from "./config.js";

/// @brief HttpOnly cookie name holding the opaque session token.
export const SESSION_COOKIE_NAME = "minute_session";

/// @brief HttpOnly cookie name identifying a browser/device across tabs.
export const DEVICE_COOKIE_NAME = "minute_device";

const DEVICE_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

/// @brief Cookie serialization options passed to @fastify/cookie in PR 2.
export type AuthCookieOptions = {
  httpOnly: true;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  path: "/";
  maxAge: number;
};

/// @brief Generates a random opaque device identifier.
/// @param randomBytesFn Random byte generator (injectable for tests).
/// @return URL-safe random device identifier string.
export function generateDeviceId(randomBytesFn: (size: number) => Buffer = randomBytes): string {
  return randomBytesFn(16).toString("base64url");
}

/// @brief Generates a 32-byte random opaque session token.
/// @param randomBytesFn Random byte generator (injectable for tests).
/// @return URL-safe 32-byte random session token.
export function generateSessionToken(
  randomBytesFn: (size: number) => Buffer = randomBytes,
): string {
  return randomBytesFn(32).toString("base64url");
}

/// @brief Hashes an opaque session token with SHA-256 for database storage.
/// @param token Raw opaque session token from cookie.
/// @return Hex-encoded SHA-256 digest.
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/// @brief Builds cookie options for the session cookie.
/// @param cfg Validated auth configuration.
/// @param maxAgeSeconds Cookie lifetime in seconds.
/// @return Cookie options for @fastify/cookie.
export function sessionCookieOptions(cfg: AuthConfig, maxAgeSeconds: number): AuthCookieOptions {
  return {
    httpOnly: true,
    secure: cfg.cookieSecure,
    sameSite: cfg.cookieSameSite,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

/// @brief Builds long-lived cookie options for the device identifier cookie.
/// @param cfg Validated auth configuration.
/// @return Cookie options for @fastify/cookie.
export function deviceCookieOptions(cfg: AuthConfig): AuthCookieOptions {
  return {
    httpOnly: true,
    secure: cfg.cookieSecure,
    sameSite: cfg.cookieSameSite,
    path: "/",
    maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
  };
}

/// @brief Builds expired cookie options to clear a cookie on logout or expiry.
/// @param cfg Validated auth configuration.
/// @return Cookie options with maxAge 0.
export function clearCookieOptions(cfg: AuthConfig): AuthCookieOptions {
  return {
    httpOnly: true,
    secure: cfg.cookieSecure,
    sameSite: cfg.cookieSameSite,
    path: "/",
    maxAge: 0,
  };
}
