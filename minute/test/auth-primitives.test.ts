import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, resetDbForTests } from "../src/db.js";
import { log } from "../src/logger.js";
import { loadAuthConfig } from "../src/auth/config.js";
import { AuthError, formatAuthError } from "../src/auth/errors.js";
import { loginSchema, parseWithSchema, signupSchema, verifyOtpSchema } from "../src/auth/schemas.js";
import { assertPasswordRules, evaluatePasswordRules } from "../src/auth/password-rules.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";
import { HibpBreachChecker, InMemoryBreachChecker } from "../src/auth/breach-check.js";
import {
  generateOtpCode,
  hashOtpCode,
  otpRateLimitKey,
  verifyOtpCodeHmac,
} from "../src/auth/otp.js";
import {
  assertValidUsername,
  generateDefaultUsername,
  isValidUsername,
} from "../src/auth/username.js";
import {
  clearCookieOptions,
  DEVICE_COOKIE_NAME,
  deviceCookieOptions,
  generateDeviceId,
  generateSessionToken,
  hashSessionToken,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from "../src/auth/device.js";
import { ConsoleEmailSender } from "../src/auth/email/console.js";
import { InMemoryEmailSender } from "../src/auth/email/memory.js";
import { BrevoEmailSender } from "../src/auth/email/brevo.js";

function withTempDb(fn: (db: ReturnType<typeof resetDbForTests>) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "minute-auth-db-"));
  const db = resetDbForTests(join(dir, "auth.sqlite"));
  try {
    fn(db);
  } finally {
    closeDb();
  }
}

test("initAuthSchema creates auth tables and enforces uniqueness", () => {
  withTempDb((db) => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    const names = new Set(tables.map((t) => t.name));
    for (const expected of [
      "runs",
      "users",
      "credentials",
      "otp_challenges",
      "sessions",
      "oauth_identities",
    ]) {
      assert.ok(names.has(expected), `missing table ${expected}`);
    }

    const now = 1_700_000_000_000;
    db.prepare(
      "INSERT INTO users (id, username, email, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("u1", "Quiet_Falcon_0001", "user@example.com", "pending", now, now);

    assert.throws(() => {
      db.prepare(
        "INSERT INTO users (id, username, email, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("u2", "quiet_falcon_0001", "other@example.com", "pending", now, now);
    });

    assert.throws(() => {
      db.prepare(
        "INSERT INTO users (id, username, email, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("u3", "other_user_0002", "USER@EXAMPLE.COM", "pending", now, now);
    });

    assert.throws(() => {
      db.prepare(
        "INSERT INTO users (id, username, email, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("u4", "other_user_0003", "user@example.com", "pending", now, now);
    });

    db.prepare(
      "INSERT INTO sessions (id_hash, user_id, device_id, created_at, last_seen_at, revoked_at, revoked_reason) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("h1", "u1", "dev1", now, now, now, "logout");
    db.prepare(
      "INSERT INTO sessions (id_hash, user_id, device_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
    ).run("h2", "u1", "dev1", now, now);
    assert.throws(() => {
      db.prepare(
        "INSERT INTO sessions (id_hash, user_id, device_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
      ).run("h3", "u1", "dev1", now, now);
    });

    db.prepare(
      "INSERT INTO oauth_identities (provider, provider_user_id, user_id, email_verified) VALUES (?, ?, ?, ?)",
    ).run("google", "sub-1", "u1", 1);
    assert.throws(() => {
      db.prepare(
        "INSERT INTO oauth_identities (provider, provider_user_id, user_id, email_verified) VALUES (?, ?, ?, ?)",
      ).run("google", "sub-1", "u1", 1);
    });
  });
});

test("loadAuthConfig validates defaults and production constraints", () => {
  const dev = loadAuthConfig({ NODE_ENV: "test" });
  assert.equal(dev.idleTimeoutDays, 30);
  assert.equal(dev.maxSessionDays, 90);
  assert.equal(dev.maxDevices, 2);
  assert.equal(dev.deviceLimitMode, "block");
  assert.equal(dev.breachFailOpen, true);
  assert.equal(dev.cookieSameSite, "lax");
  assert.equal(dev.cookieSecure, false);
  assert.equal(dev.otpResendCooldownSeconds, 60);
  assert.equal(dev.otpResendsPerHour, 5);

  const crossOrigin = loadAuthConfig({ NODE_ENV: "test", AUTH_COOKIE_SAMESITE: "none" });
  assert.equal(crossOrigin.cookieSecure, true);

  assert.throws(() =>
    loadAuthConfig({ NODE_ENV: "production", AUTH_EMAIL_MODE: "memory", AUTH_OTP_SECRET: "short" }),
  );
  assert.throws(() =>
    loadAuthConfig({
      NODE_ENV: "production",
      AUTH_EMAIL_MODE: "console",
      AUTH_OTP_SECRET: "x".repeat(32),
    }),
  );
  assert.throws(() =>
    loadAuthConfig({ NODE_ENV: "development", AUTH_EMAIL_MODE: "brevo", BREVO_API_KEY: "" }),
  );
});

test("schemas and AuthError formatting", () => {
  const parsed = parseWithSchema(signupSchema, {
    email: "  user@example.com ",
    password: "alpha1234",
  });
  assert.equal(parsed.email, "user@example.com");
  assert.equal("username" in parsed, false);

  const login = parseWithSchema(loginSchema, {
    email: "user@example.com",
    password: "alpha1234",
    identifier: "user@example.com",
  });
  assert.equal(login.identifier, "user@example.com");

  assert.throws(
    () => parseWithSchema(verifyOtpSchema, { challengeId: "c1", code: "abc" }),
    (err: unknown) => err instanceof AuthError && err.code === "VALIDATION_ERROR" && err.status === 400,
  );

  const body = formatAuthError(new AuthError("SESSION_EXPIRED", "Expired", "idle"));
  assert.deepEqual(body, {
    error: { code: "SESSION_EXPIRED", message: "Expired", reason: "idle" },
  });
});

test("password rules enforce GitHub rules and 128-char cap", () => {
  assertPasswordRules("ab1cdefg");
  assertPasswordRules("UPPER_ONLY_FIFTEEN");
  assert.equal(evaluatePasswordRules("ab1cdefg").passed, 3);

  assert.throws(
    () => assertPasswordRules("a1b2c3d"),
    (err: unknown) => err instanceof AuthError && err.code === "PASSWORD_TOO_SHORT",
  );
  assert.throws(
    () => assertPasswordRules("abcdefgh"),
    (err: unknown) => err instanceof AuthError && err.code === "PASSWORD_WEAK",
  );
  assert.throws(
    () => assertPasswordRules("12345678"),
    (err: unknown) => err instanceof AuthError && err.code === "PASSWORD_WEAK",
  );
  assert.throws(
    () => assertPasswordRules("a1".repeat(65)),
    (err: unknown) => err instanceof AuthError && err.code === "PASSWORD_TOO_LONG",
  );
});

test("Argon2id hashPassword and verifyPassword use OWASP parameters", async () => {
  const sample = "maple-lantern-9";
  const encoded = await hashPassword(sample);
  assert.match(encoded, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.equal(await verifyPassword(encoded, sample), true);
  assert.equal(await verifyPassword(encoded, "wrong-value"), false);
  assert.equal(await verifyPassword("not-a-hash", sample), false);
});

test("breach checkers detect matches and query HIBP k-anonymity range API", async () => {
  const mem = new InMemoryBreachChecker(["common-phrase-1"]);
  assert.equal(await mem.isBreached("common-phrase-1"), true);
  assert.equal(await mem.isBreached("unique-phrase-9"), false);

  const failing = new InMemoryBreachChecker([], new Error("upstream down"));
  await assert.rejects(() => failing.isBreached("anything"), /upstream down/);

  const requestedUrls: string[] = [];
  const hibp = new HibpBreachChecker(async (input) => {
    requestedUrls.push(String(input));
    // SHA-1("hello") = AAF4C61DDCC5E8A2DABEDE0F3B482CD9AEA9434D
    return new Response(
      "00000000000000000000000000000000000:1\r\n61DDCC5E8A2DABEDE0F3B482CD9AEA9434D:42\r\n",
      { status: 200 },
    );
  });
  assert.equal(await hibp.isBreached("hello"), true);
  assert.equal(requestedUrls[0], "https://api.pwnedpasswords.com/range/AAF4C");

  const cleanHibp = new HibpBreachChecker(
    async () => new Response("61DDCC5E8A2DABEDE0F3B482CD9AEA9434D:0\r\n", { status: 200 }),
  );
  assert.equal(await cleanHibp.isBreached("hello"), false);
});

test("OTP generation, challenge-bound HMAC, and rate key namespacing", () => {
  const code = generateOtpCode(() => 42);
  assert.equal(code, "000042");

  const mac = hashOtpCode("unit-test-hmac-key", "chal-1", code);
  assert.equal(verifyOtpCodeHmac("unit-test-hmac-key", "chal-1", code, mac), true);
  assert.equal(verifyOtpCodeHmac("unit-test-hmac-key", "chal-2", code, mac), false);
  assert.equal(verifyOtpCodeHmac("unit-test-hmac-key", "chal-1", "000043", mac), false);
  assert.equal(otpRateLimitKey("u-123"), "auth:otp:u-123");
});

test("username generation and validation", () => {
  const generated = generateDefaultUsername(() => 0);
  assert.match(generated, /^[a-z]+_[a-z]+_\d{4}$/);
  assert.equal(isValidUsername(generated), true);
  assert.equal(assertValidUsername("  ada_lovelace_1 "), "ada_lovelace_1");

  assert.throws(
    () => assertValidUsername("ab"),
    (err: unknown) => err instanceof AuthError && err.code === "USERNAME_INVALID",
  );
  assert.throws(
    () => assertValidUsername("bad name!"),
    (err: unknown) => err instanceof AuthError && err.code === "USERNAME_INVALID",
  );
});

test("device helpers build cookie names, tokens, and options", () => {
  assert.equal(SESSION_COOKIE_NAME, "minute_session");
  assert.equal(DEVICE_COOKIE_NAME, "minute_device");
  const devId = generateDeviceId();
  const token = generateSessionToken();
  assert.ok(devId.length >= 20);
  assert.ok(token.length >= 40);
  assert.equal(hashSessionToken(token).length, 64);

  const cfg = loadAuthConfig({ NODE_ENV: "development" });
  assert.deepEqual(sessionCookieOptions(cfg, 600), {
    httpOnly: true,
    secure: false,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
  assert.equal(deviceCookieOptions(cfg).maxAge, 400 * 24 * 60 * 60);
  assert.equal(clearCookieOptions(cfg).maxAge, 0);
});

test("email senders: Console, InMemory, and Brevo", async () => {
  assert.throws(() => new ConsoleEmailSender("production"), /production/);
  const devConsole = new ConsoleEmailSender("development");
  await devConsole.send("user@example.com", "Verify", "text", "<p>html</p>");

  const mem = new InMemoryEmailSender();
  await mem.send("user@example.com", "Subject", "Body", "<p>Body</p>");
  assert.equal(mem.sent.length, 1);
  assert.equal(mem.sent[0]?.to, "user@example.com");
  mem.clear();
  assert.equal(mem.sent.length, 0);

  let capturedBody = "";
  const brevo = new BrevoEmailSender({
    apiKey: "placeholder-key",
    senderEmail: "noreply@minute.local",
    senderName: "Minute",
    fetchFn: async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ messageId: "1" }), { status: 201 });
    },
  });
  await brevo.send("user@example.com", "Code", "text", "<p>html</p>");
  assert.match(capturedBody, /noreply@minute\.local/);

  const failingBrevo = new BrevoEmailSender({
    apiKey: "placeholder-key",
    senderEmail: "noreply@minute.local",
    senderName: "Minute",
    fetchFn: async () => new Response("bad", { status: 500 }),
  });
  await assert.rejects(
    () => failingBrevo.send("user@example.com", "Code", "text", "<p>html</p>"),
    (err: unknown) => err instanceof AuthError && err.code === "EMAIL_SEND_FAILED",
  );
});

test("logger initializes with auth redaction paths", () => {
  assert.equal(typeof log.info, "function");
  log.debug(
    {
      password: "redacted-input",
      code: "000000",
      otp: "000000",
      cookie: "s=1",
      "set-cookie": "s=1",
      authorization: "Bearer x",
    },
    "redaction smoke check",
  );
});
