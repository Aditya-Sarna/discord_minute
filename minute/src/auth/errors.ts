/// @brief Fixed set of machine-readable authentication error codes.
export type AuthErrorCode =
  | "VALIDATION_ERROR"
  | "USERNAME_INVALID"
  | "USERNAME_TAKEN"
  | "EMAIL_TAKEN"
  | "PASSWORD_TOO_SHORT"
  | "PASSWORD_TOO_LONG"
  | "PASSWORD_WEAK"
  | "PASSWORD_BREACHED"
  | "INVALID_CREDENTIALS"
  | "AUTH_RATE_LIMITED"
  | "EMAIL_NOT_VERIFIED"
  | "OTP_INVALID"
  | "OTP_EXPIRED"
  | "OTP_CONSUMED"
  | "OTP_ATTEMPTS_EXCEEDED"
  | "OTP_COOLDOWN"
  | "OTP_RATE_LIMITED"
  | "SESSION_REQUIRED"
  | "SESSION_REVOKED"
  | "SESSION_EXPIRED"
  | "DEVICE_LIMIT_REACHED"
  | "NOT_CONFIGURED"
  | "OAUTH_FAILED"
  | "OAUTH_EMAIL_UNVERIFIED"
  | "EMAIL_SEND_FAILED"
  | "INTERNAL_ERROR";

const STATUS_BY_CODE: Record<AuthErrorCode, number> = {
  VALIDATION_ERROR: 400,
  USERNAME_INVALID: 400,
  USERNAME_TAKEN: 409,
  EMAIL_TAKEN: 409,
  PASSWORD_TOO_SHORT: 400,
  PASSWORD_TOO_LONG: 400,
  PASSWORD_WEAK: 400,
  PASSWORD_BREACHED: 400,
  INVALID_CREDENTIALS: 401,
  AUTH_RATE_LIMITED: 429,
  EMAIL_NOT_VERIFIED: 403,
  OTP_INVALID: 400,
  OTP_EXPIRED: 400,
  OTP_CONSUMED: 409,
  OTP_ATTEMPTS_EXCEEDED: 429,
  OTP_COOLDOWN: 429,
  OTP_RATE_LIMITED: 429,
  SESSION_REQUIRED: 401,
  SESSION_REVOKED: 401,
  SESSION_EXPIRED: 401,
  DEVICE_LIMIT_REACHED: 403,
  NOT_CONFIGURED: 501,
  OAUTH_FAILED: 400,
  OAUTH_EMAIL_UNVERIFIED: 403,
  EMAIL_SEND_FAILED: 502,
  INTERNAL_ERROR: 500,
};

/// @brief Standard HTTP error payload returned by all auth endpoints.
export type AuthErrorBody = {
  error: {
    code: AuthErrorCode;
    message: string;
    reason?: "idle" | "max_age" | "device_limit" | "logout";
  };
};

/// @brief Typed domain error thrown by authentication modules.
export class AuthError extends Error {
  /// @brief Machine-readable error code.
  public readonly code: AuthErrorCode;
  /// @brief HTTP status code associated with this error.
  public readonly status: number;
  /// @brief Optional machine-readable sub-reason (for session expiry).
  public readonly reason?: "idle" | "max_age" | "device_limit" | "logout";

  /// @brief Creates a typed AuthError.
  /// @param code Fixed AuthErrorCode value.
  /// @param message User-safe error message.
  /// @param reason Optional session expiry/revocation reason.
  public constructor(
    code: AuthErrorCode,
    message: string,
    reason?: "idle" | "max_age" | "device_limit" | "logout",
  ) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = authErrorStatus(code);
    this.reason = reason;
  }
}

/// @brief Maps an AuthErrorCode to its HTTP status code.
/// @param code AuthErrorCode value.
/// @return HTTP status code.
export function authErrorStatus(code: AuthErrorCode): number {
  return STATUS_BY_CODE[code];
}

/// @brief Formats an AuthError into the public API error response shape.
/// @param err AuthError instance.
/// @return JSON-serializable error body.
export function formatAuthError(err: AuthError): AuthErrorBody {
  const error: AuthErrorBody["error"] = {
    code: err.code,
    message: err.message,
  };
  if (err.reason !== undefined) {
    error.reason = err.reason;
  }
  return { error };
}
