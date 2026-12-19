import { createHmac, timingSafeEqual } from "node:crypto";

/// @brief Generates a zero-padded six-digit one-time verification code.
/// @param randomInt Function returning a random integer in [0, max).
/// @return Six-digit numeric string.
export function generateOtpCode(randomInt: (max: number) => number): string {
  return randomInt(1_000_000).toString().padStart(6, "0");
}

/// @brief Computes a keyed HMAC-SHA256 bound to a specific OTP challenge id.
/// @param secret Server HMAC secret.
/// @param challengeId Unique OTP challenge identifier.
/// @param code Six-digit verification code.
/// @return Hex-encoded HMAC digest.
export function hashOtpCode(secret: string, challengeId: string, code: string): string {
  return createHmac("sha256", secret).update(`${challengeId}:${code}`).digest("hex");
}

/// @brief Verifies an OTP code against a stored challenge-bound HMAC in constant time.
/// @param secret Server HMAC secret.
/// @param challengeId Unique OTP challenge identifier.
/// @param code Candidate verification code.
/// @param expectedHmac Stored hex-encoded HMAC digest.
/// @return True when the HMACs match, false otherwise.
export function verifyOtpCodeHmac(
  secret: string,
  challengeId: string,
  code: string,
  expectedHmac: string,
): boolean {
  const actual = Buffer.from(hashOtpCode(secret, challengeId, code), "hex");
  const expected = Buffer.from(expectedHmac, "hex");
  if (actual.length === 0 || actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

/// @brief Returns a namespaced rate_events key for per-user OTP hourly limits.
/// @param userId User identifier.
/// @return Namespaced key that cannot collide with Slack/Discord rate-limit keys.
export function otpRateLimitKey(userId: string): string {
  return `auth:otp:${userId}`;
}
