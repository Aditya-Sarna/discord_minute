import { AuthError, type AuthErrorCode } from "./errors.js";

/// @brief Maximum permitted password length in characters.
export const PASSWORD_MAX_LENGTH = 128;

/// @brief Minimum password length when paired with lowercase and digit characters.
export const PASSWORD_MIN_LENGTH = 8;

/// @brief Password length at which any character mix is accepted.
export const PASSWORD_STRONG_LENGTH = 15;

/// @brief Summary of password rule evaluation for validation and UI meters.
export type PasswordRuleEvaluation = {
  valid: boolean;
  passed: number;
  total: number;
  failedCode?: AuthErrorCode;
  message?: string;
};

/// @brief Evaluates GitHub-style password rules and maximum length cap.
/// @param password Candidate plaintext password.
/// @return Structured rule evaluation result.
export function evaluatePasswordRules(password: string): PasswordRuleEvaluation {
  const withinMax = password.length <= PASSWORD_MAX_LENGTH;
  const hasMin = password.length >= PASSWORD_MIN_LENGTH;
  const hasLowerAndDigit = /[a-z]/.test(password) && /[0-9]/.test(password);
  const meetsStrength = password.length >= PASSWORD_STRONG_LENGTH || (hasMin && hasLowerAndDigit);

  if (!withinMax) {
    return {
      valid: false,
      passed: 0,
      total: 3,
      failedCode: "PASSWORD_TOO_LONG",
      message: "Password must be at most 128 characters.",
    };
  }
  if (!hasMin) {
    return {
      valid: false,
      passed: 1,
      total: 3,
      failedCode: "PASSWORD_TOO_SHORT",
      message: "Password must be at least 8 characters.",
    };
  }
  if (!meetsStrength) {
    return {
      valid: false,
      passed: 2,
      total: 3,
      failedCode: "PASSWORD_WEAK",
      message: "Use at least 8 characters with a lowercase letter and a number, or 15+ characters.",
    };
  }
  return { valid: true, passed: 3, total: 3 };
}

/// @brief Asserts that a candidate password satisfies all password rules.
/// @param password Candidate plaintext password.
/// @throws AuthError with PASSWORD_TOO_LONG, PASSWORD_TOO_SHORT, or PASSWORD_WEAK.
export function assertPasswordRules(password: string): void {
  const result = evaluatePasswordRules(password);
  if (!result.valid && result.failedCode && result.message) {
    throw new AuthError(result.failedCode, result.message);
  }
}
