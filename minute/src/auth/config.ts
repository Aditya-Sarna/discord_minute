import { z } from "zod";

const DEV_FALLBACK_OTP_SECRET = "minute-dev-otp-secret-change-in-production-32b";

const boolFromEnv = (fallback: boolean) =>
  z.preprocess((val) => {
    if (val === undefined || val === "") return fallback;
    if (val === true || val === "true") return true;
    if (val === false || val === "false") return false;
    return val;
  }, z.boolean());

const intFromEnv = (fallback: number, min = 1) =>
  z.preprocess((val) => {
    if (val === undefined || val === "") return fallback;
    return Number(val);
  }, z.number().int().min(min));

const authEnvSchema = z.object({
  NODE_ENV: z.string().default("development"),
  AUTH_EMAIL_MODE: z.enum(["console", "memory", "brevo"]).default("console"),
  BREVO_API_KEY: z.string().default(""),
  AUTH_EMAIL_FROM: z.string().email().default("noreply@minute.local"),
  AUTH_EMAIL_FROM_NAME: z.string().min(1).default("Minute"),
  AUTH_OTP_SECRET: z.string().default(""),
  AUTH_IDLE_TIMEOUT_DAYS: intFromEnv(30),
  AUTH_MAX_SESSION_DAYS: intFromEnv(90),
  AUTH_MAX_DEVICES: intFromEnv(2),
  AUTH_DEVICE_LIMIT_MODE: z.enum(["evict_oldest", "block"]).default("block"),
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  GITHUB_CLIENT_ID: z.string().default(""),
  GITHUB_CLIENT_SECRET: z.string().default(""),
  AUTH_BREACH_FAIL_OPEN: boolFromEnv(true),
  AUTH_HIBP_ENABLED: boolFromEnv(true),
  AUTH_COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"),
  AUTH_COOKIE_SECURE: z.string().optional(),
  AUTH_OTP_TTL_MINUTES: intFromEnv(10),
  AUTH_OTP_MAX_ATTEMPTS: intFromEnv(5),
  AUTH_OTP_RESEND_COOLDOWN_SECONDS: intFromEnv(60),
  AUTH_OTP_RESENDS_PER_HOUR: intFromEnv(5),
  AUTH_INACTIVITY_JOB_ENABLED: boolFromEnv(true),
  AUTH_INACTIVITY_JOB_INTERVAL_HOURS: intFromEnv(24),
  AUTH_INACTIVITY_MAX_EMAILS_PER_RUN: intFromEnv(100),
  AUTH_INACTIVITY_RESERVATION_STALE_MINUTES: intFromEnv(30),
});

/// @brief Validated authentication module runtime configuration.
export type AuthConfig = {
  nodeEnv: string;
  emailMode: "console" | "memory" | "brevo";
  brevoApiKey: string;
  emailFrom: string;
  emailFromName: string;
  otpSecret: string;
  idleTimeoutDays: number;
  maxSessionDays: number;
  maxDevices: number;
  deviceLimitMode: "evict_oldest" | "block";
  googleClientId: string;
  googleClientSecret: string;
  githubClientId: string;
  githubClientSecret: string;
  breachFailOpen: boolean;
  hibpEnabled: boolean;
  cookieSameSite: "lax" | "strict" | "none";
  cookieSecure: boolean;
  otpTtlMinutes: number;
  otpMaxAttempts: number;
  otpResendCooldownSeconds: number;
  otpResendsPerHour: number;
  inactivityJobEnabled: boolean;
  inactivityJobIntervalHours: number;
  inactivityMaxEmailsPerRun: number;
  inactivityReservationStaleMinutes: number;
};

/// @brief Parses and validates auth environment variables using Zod.
/// @param env Environment variable map (defaults to process.env).
/// @return Validated AuthConfig object.
/// @throws Error when required production secrets or Brevo settings are missing.
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const parsed = authEnvSchema.parse(env);
  const isProd = parsed.NODE_ENV === "production";
  const isLocalEnv = env.NODE_ENV === "development" || env.NODE_ENV === "test";

  if (isProd && parsed.AUTH_OTP_SECRET.length < 32) {
    throw new Error("AUTH_OTP_SECRET must be at least 32 characters in production");
  }
  if (!parsed.AUTH_OTP_SECRET && !isLocalEnv) throw new Error("AUTH_OTP_SECRET is required unless NODE_ENV is explicitly development or test");
  if (parsed.AUTH_EMAIL_MODE === "brevo" && !parsed.BREVO_API_KEY) {
    throw new Error("BREVO_API_KEY is required when AUTH_EMAIL_MODE=brevo");
  }
  if (isProd && parsed.AUTH_EMAIL_MODE === "console") {
    throw new Error("AUTH_EMAIL_MODE=console is not allowed in production");
  }

  const secureOverride =
    parsed.AUTH_COOKIE_SECURE === "true"
      ? true
      : parsed.AUTH_COOKIE_SECURE === "false"
        ? false
        : undefined;
  const cookieSecure =
    secureOverride ?? (isProd || parsed.AUTH_COOKIE_SAMESITE === "none");

  return {
    nodeEnv: parsed.NODE_ENV,
    emailMode: parsed.AUTH_EMAIL_MODE,
    brevoApiKey: parsed.BREVO_API_KEY,
    emailFrom: parsed.AUTH_EMAIL_FROM,
    emailFromName: parsed.AUTH_EMAIL_FROM_NAME,
    otpSecret: parsed.AUTH_OTP_SECRET || DEV_FALLBACK_OTP_SECRET,
    idleTimeoutDays: parsed.AUTH_IDLE_TIMEOUT_DAYS,
    maxSessionDays: parsed.AUTH_MAX_SESSION_DAYS,
    maxDevices: parsed.AUTH_MAX_DEVICES,
    deviceLimitMode: parsed.AUTH_DEVICE_LIMIT_MODE,
    googleClientId: parsed.GOOGLE_CLIENT_ID,
    googleClientSecret: parsed.GOOGLE_CLIENT_SECRET,
    githubClientId: parsed.GITHUB_CLIENT_ID,
    githubClientSecret: parsed.GITHUB_CLIENT_SECRET,
    breachFailOpen: parsed.AUTH_BREACH_FAIL_OPEN,
    hibpEnabled: parsed.AUTH_HIBP_ENABLED,
    cookieSameSite: parsed.AUTH_COOKIE_SAMESITE,
    cookieSecure,
    otpTtlMinutes: parsed.AUTH_OTP_TTL_MINUTES,
    otpMaxAttempts: parsed.AUTH_OTP_MAX_ATTEMPTS,
    otpResendCooldownSeconds: parsed.AUTH_OTP_RESEND_COOLDOWN_SECONDS,
    otpResendsPerHour: parsed.AUTH_OTP_RESENDS_PER_HOUR,
    inactivityJobEnabled: parsed.AUTH_INACTIVITY_JOB_ENABLED,
    inactivityJobIntervalHours: parsed.AUTH_INACTIVITY_JOB_INTERVAL_HOURS,
    inactivityMaxEmailsPerRun: parsed.AUTH_INACTIVITY_MAX_EMAILS_PER_RUN,
    inactivityReservationStaleMinutes: parsed.AUTH_INACTIVITY_RESERVATION_STALE_MINUTES,
  };
}
