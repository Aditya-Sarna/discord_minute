import type { DatabaseSync } from "node:sqlite";
import type { BreachChecker } from "./breach-check.js";
import type { AuthConfig } from "./config.js";
import type { EmailSender } from "./email/types.js";

/// @brief Injected runtime dependencies for all authentication flows.
export type AuthDeps = {
  db: DatabaseSync;
  config: AuthConfig;
  emailSender: EmailSender;
  breachChecker: BreachChecker;
  now: () => number;
  randomInt: (max: number) => number;
  randomBytes: (size: number) => Buffer;
};

/// @brief Public user projection returned by authentication endpoints.
export type PublicAuthUser = {
  id: string;
  username: string;
  email: string;
};

/// @brief Public OTP challenge response returned after signup, login, or resend.
export type ChallengeIssued = {
  challengeId: string;
  expiresAt: number;
};

/// @brief Authenticated session bundle returned after OTP verification completes.
export type AuthenticatedResult = {
  user: PublicAuthUser;
  sessionToken: string;
  deviceId: string;
  maxAgeSeconds: number;
};
