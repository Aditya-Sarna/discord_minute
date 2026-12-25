import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { closeDb, resetDbForTests } from "../src/db.js";
import { initAuthSchema } from "../src/auth/auth-schema.js";
import { authPlugin } from "../src/auth/index.js";
import { loadAuthConfig } from "../src/auth/config.js";
import { InMemoryEmailSender } from "../src/auth/email/memory.js";
import { InMemoryBreachChecker } from "../src/auth/breach-check.js";
import { DEVICE_COOKIE_NAME, SESSION_COOKIE_NAME } from "../src/auth/device.js";

const TEST_OTP = "654321";
const MINUTE_MS = 60_000;

type Harness = {
  app: FastifyInstance;
  db: ReturnType<typeof resetDbForTests>;
  email: InMemoryEmailSender;
  cookie: string;
  now: () => number;
  advance: (ms: number) => void;
  close: () => Promise<void>;
};

async function createHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "minute-auth-delete-"));
  const db = resetDbForTests(join(dir, "delete.sqlite"));
  const email = new InMemoryEmailSender();
  let currentNow = 1_700_000_000_000;
  let sequence = 0;

  const app = Fastify({ logger: false });
  await app.register(authPlugin, {
    db,
    config: loadAuthConfig({ NODE_ENV: "test", AUTH_EMAIL_MODE: "memory" }),
    emailSender: email,
    breachChecker: new InMemoryBreachChecker(),
    now: () => currentNow,
    randomInt: (max: number) => max === 1_000_000 ? Number(TEST_OTP) : sequence++ % max,
    randomBytes: (size: number) => {
      const value = Buffer.alloc(size);
      value.writeUInt32BE(++sequence, 0);
      randomBytes(Math.max(0, size - 4)).copy(value, 4);
      return value;
    },
  });

  const signup = await app.inject({
    method: "POST",
    url: "/auth/signup",
    payload: { email: "delete@example.com", password: "lantern-meadow-9" },
  });
  assert.equal(signup.statusCode, 201);
  const signupChallengeId = signup.json().challengeId as string;

  const signupVerify = await app.inject({
    method: "POST",
    url: "/auth/signup/verify",
    payload: { challengeId: signupChallengeId, code: TEST_OTP },
  });
  assert.equal(signupVerify.statusCode, 200);

  const rawCookie = signupVerify.headers["set-cookie"];
  const cookieList = Array.isArray(rawCookie) ? rawCookie : [String(rawCookie)];
  const cookie = cookieList.map((item) => String(item).split(";")[0]).join("; ");
  assert.ok(cookie.includes(SESSION_COOKIE_NAME + "="));
  assert.ok(cookie.includes(DEVICE_COOKIE_NAME + "="));

  return {
    app,
    db,
    email,
    cookie,
    now: () => currentNow,
    advance: (ms: number) => { currentNow += ms; },
    close: async () => {
      await app.close();
      closeDb();
    },
  };
}

function latestEmailCode(email: InMemoryEmailSender): string {
  const body = email.sent.at(-1)?.textBody ?? "";
  const match = body.match(/^\d{6}$/m);
  assert.ok(match, "expected six-digit OTP on a line by itself");
  return match[0];
}

async function requestDeletion(h: Harness, password = "lantern-meadow-9") {
  return h.app.inject({
    method: "POST",
    url: "/auth/delete/request",
    headers: { cookie: h.cookie },
    payload: { currentPassword: password },
  });
}

test("account deletion requires current password and sends a fresh deletion OTP", async () => {
  const h = await createHarness();
  try {
    const sentBefore = h.email.sent.length;
    const wrongPassword = await requestDeletion(h, "not-the-current-password");
    assert.equal(wrongPassword.statusCode, 401);
    assert.equal(wrongPassword.json().error.code, "INVALID_CREDENTIALS");
    assert.equal(h.email.sent.length, sentBefore);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n, 1);

    const request = await requestDeletion(h);
    assert.equal(request.statusCode, 200);
    assert.equal(h.email.sent.length, sentBefore + 1);
    assert.match(h.email.sent.at(-1)?.subject ?? "", /account deletion/i);
    const challengeId = request.json().challengeId as string;
    const challenge = h.db
      .prepare("SELECT purpose, max_attempts, expires_at FROM otp_challenges WHERE id = ?")
      .get(challengeId) as { purpose: string; max_attempts: number; expires_at: number };
    assert.equal(challenge.purpose, "delete");
    assert.equal(challenge.max_attempts, 3);
    assert.equal(challenge.expires_at, h.now() + 10 * MINUTE_MS);

    const unauthenticatedResend = await h.app.inject({
      method: "POST",
      url: "/auth/otp/resend",
      payload: { challengeId },
    });
    assert.equal(unauthenticatedResend.statusCode, 401);
    assert.equal(unauthenticatedResend.json().error.code, "SESSION_REQUIRED");
  } finally {
    await h.close();
  }
});

test("account deletion password re-authentication is rate limited per account for 15 minutes", async () => {
  const h = await createHarness();
  try {
    const user = h.db
      .prepare("SELECT id FROM users WHERE email = ?")
      .get("delete@example.com") as { id: string };
    const accountDeleteKey = "auth:delete:account:" +
      createHash("sha256").update(user.id.trim().toLowerCase()).digest("hex");

    // The login policy permits five account attempts in a rolling 15-minute window.
    for (let attempt = 0; attempt < 5; attempt++) {
      const failed = await requestDeletion(h, "incorrect-password");
      assert.equal(failed.statusCode, 401);
      assert.equal(failed.json().error.code, "INVALID_CREDENTIALS");
    }
    assert.equal(
      (h.db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ?").get(accountDeleteKey) as { n: number }).n,
      5,
      "each re-authentication request should be recorded against the account",
    );

    const blocked = await requestDeletion(h);
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error.code, "AUTH_RATE_LIMITED");
    assert.equal(h.email.sent.length, 1, "a blocked request must not send a deletion OTP");

    // The same account can retry after the rolling window has elapsed.
    h.advance(15 * MINUTE_MS + 1);
    const allowed = await requestDeletion(h);
    assert.equal(allowed.statusCode, 200);
    assert.equal(h.email.sent.length, 2);
  } finally {
    await h.close();
  }
});

test("wrong deletion-purpose OTP locks after three attempts without deleting the account", async () => {
  const h = await createHarness();
  try {
    const request = await requestDeletion(h);
    assert.equal(request.statusCode, 200);
    const challengeId = request.json().challengeId as string;

    for (let attempt = 1; attempt <= 3; attempt++) {
      const response = await h.app.inject({
        method: "POST",
        url: "/auth/delete/verify",
        headers: { cookie: h.cookie },
        payload: { challengeId, code: "000000" },
      });
      assert.equal(response.statusCode, attempt === 3 ? 429 : 400);
      assert.equal(
        response.json().error.code,
        attempt === 3 ? "OTP_ATTEMPTS_EXCEEDED" : "OTP_INVALID",
      );
    }

    const correctAfterLock = await h.app.inject({
      method: "POST",
      url: "/auth/delete/verify",
      headers: { cookie: h.cookie },
      payload: { challengeId, code: latestEmailCode(h.email) },
    });
    assert.equal(correctAfterLock.statusCode, 429);
    assert.equal(correctAfterLock.json().error.code, "OTP_ATTEMPTS_EXCEEDED");
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n, 1);
  } finally {
    await h.close();
  }
});

test("expired deletion OTP leaves the account and its session intact", async () => {
  const h = await createHarness();
  try {
    const request = await requestDeletion(h);
    const challengeId = request.json().challengeId as string;
    h.advance(10 * MINUTE_MS + 1);

    const expired = await h.app.inject({
      method: "POST",
      url: "/auth/delete/verify",
      headers: { cookie: h.cookie },
      payload: { challengeId, code: latestEmailCode(h.email) },
    });
    assert.equal(expired.statusCode, 400);
    assert.equal(expired.json().error.code, "OTP_EXPIRED");
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n, 1);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL").get() as { n: number }).n, 1);
  } finally {
    await h.close();
  }
});

test("signup/reset OTPs cannot authorize deletion", async () => {
  const h = await createHarness();
  try {
    const request = await requestDeletion(h);
    assert.equal(request.statusCode, 200);
    const user = h.db.prepare("SELECT id FROM users WHERE email = ?").get("delete@example.com") as { id: string };
    const now = h.now();
    h.db.prepare(
      "INSERT INTO otp_challenges (id, user_id, purpose, code_hmac, expires_at, attempts, max_attempts, consumed_at, created_at, last_sent_at) VALUES (?, ?, ?, ?, ?, 0, 5, NULL, ?, ?)",
    ).run("old-reset-challenge", user.id, "reset", "not-a-real-hmac", now + MINUTE_MS, now, now);

    const response = await h.app.inject({
      method: "POST",
      url: "/auth/delete/verify",
      headers: { cookie: h.cookie },
      payload: { challengeId: "old-reset-challenge", code: TEST_OTP },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, "OTP_INVALID");
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n, 1);
  } finally {
    await h.close();
  }
});

test("successful deletion atomically removes credentials, all sessions, OTPs and linked identities", async () => {
  const h = await createHarness();
  try {
    const user = h.db
      .prepare("SELECT id, username FROM users WHERE email = ?")
      .get("delete@example.com") as { id: string; username: string };
    const request = await requestDeletion(h);
    assert.equal(request.statusCode, 200);
    const challengeId = request.json().challengeId as string;

    // Seed a second active session and provider identities to verify complete cleanup.
    h.db.prepare(
      "INSERT INTO sessions (id_hash, user_id, device_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
    ).run("b".repeat(64), user.id, "second-device", h.now(), h.now());
    h.db.prepare(
      "INSERT INTO oauth_identities (provider, provider_user_id, user_id, email_verified) VALUES (?, ?, ?, ?)",
    ).run("google", "google-subject-test", user.id, 1);
    h.db.prepare(
      "INSERT INTO oauth_identities (provider, provider_user_id, user_id, email_verified) VALUES (?, ?, ?, ?)",
    ).run("github", "github-subject-test", user.id, 1);
    h.db.prepare(
      "INSERT INTO otp_challenges (id, user_id, purpose, code_hmac, expires_at, attempts, max_attempts, consumed_at, created_at, last_sent_at) VALUES (?, ?, ?, ?, ?, 0, 5, NULL, ?, ?)",
    ).run("old-reset-challenge", user.id, "reset", "old-reset-hmac", h.now() + MINUTE_MS, h.now(), h.now());
    h.db.prepare(
      "INSERT INTO otp_challenges (id, user_id, purpose, code_hmac, expires_at, attempts, max_attempts, consumed_at, created_at, last_sent_at) VALUES (?, ?, ?, ?, ?, 0, 5, NULL, ?, ?)",
    ).run("old-login-challenge", user.id, "login", "old-login-hmac", h.now() + MINUTE_MS, h.now(), h.now());
    const accountKeyHash = createHash("sha256").update(user.id.trim().toLowerCase()).digest("hex");
    const accountLoginKey = "auth:login:account:" + accountKeyHash;
    const accountDeleteKey = "auth:delete:account:" + accountKeyHash;
    const sharedIpKey = "auth:login:ip:" + createHash("sha256").update("127.0.0.1").digest("hex");
    h.db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").run("auth:otp:" + user.id, h.now());
    h.db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").run(accountLoginKey, h.now());
    h.db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").run(accountDeleteKey, h.now());
    h.db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").run(sharedIpKey, h.now());

    // A reset-purpose OTP must not work for deletion.
    const wrongPurpose = await h.app.inject({
      method: "POST",
      url: "/auth/delete/verify",
      headers: { cookie: h.cookie },
      payload: { challengeId: "old-reset-challenge", code: TEST_OTP },
    });
    assert.equal(wrongPurpose.statusCode, 400);
    assert.equal(wrongPurpose.json().error.code, "OTP_INVALID");

    const verified = await h.app.inject({
      method: "POST",
      url: "/auth/delete/verify",
      headers: { cookie: h.cookie },
      payload: { challengeId, code: latestEmailCode(h.email) },
    });
    assert.equal(verified.statusCode, 200);
    assert.deepEqual(verified.json(), { ok: true });

    for (const table of ["users", "credentials", "sessions", "otp_challenges", "oauth_identities"]) {
      const row = h.db.prepare("SELECT COUNT(*) AS n FROM " + table).get() as { n: number };
      assert.equal(row.n, 0, table + " should be empty after account deletion");
    }
    assert.equal(
      (h.db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = ?").get(user.username) as { n: number }).n,
      0,
      "the deleted username must be released",
    );
    assert.equal(
      (h.db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key IN (?, ?, ?)").get("auth:otp:" + user.id, accountLoginKey, accountDeleteKey) as { n: number }).n,
      0,
      "account-owned OTP/login/deletion rate limits must be removed",
    );
    assert.equal(
      (h.db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ?").get(sharedIpKey) as { n: number }).n,
      1,
      "shared IP rate limits must remain intact",
    );
    const clearCookies = verified.headers["set-cookie"];
    const clearCookieText = Array.isArray(clearCookies) ? clearCookies.join(";") : String(clearCookies);
    assert.match(clearCookieText, /Max-Age=0/i);

    const me = await h.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: h.cookie },
    });
    assert.equal(me.statusCode, 401);
  } finally {
    await h.close();
  }
});

test("existing OTP tables migrate to allow delete while preserving reset challenges", () => {
  const dir = mkdtempSync(join(tmpdir(), "minute-auth-delete-migration-"));
  const db = new DatabaseSync(join(dir, "legacy.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE COLLATE NOCASE,
        email TEXT NOT NULL UNIQUE,
        email_verified_at INTEGER,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE otp_challenges (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'login', 'reset')),
        code_hmac TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL,
        last_sent_at INTEGER NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO users (id, username, email, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("migration-user", "migration_user", "migration@example.com", "active", 1, 1);
    db.prepare(
      "INSERT INTO otp_challenges (id, user_id, purpose, code_hmac, expires_at, max_attempts, created_at, last_sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("legacy-reset", "migration-user", "reset", "legacy-hmac", 10_000, 5, 1, 1);

    initAuthSchema(db);

    const schema = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'otp_challenges'",
    ).get() as { sql: string };
    assert.match(schema.sql, /'delete'/);
    assert.equal(
      (db.prepare("SELECT purpose FROM otp_challenges WHERE id = ?").get("legacy-reset") as { purpose: string }).purpose,
      "reset",
    );
    db.prepare(
      "INSERT INTO otp_challenges (id, user_id, purpose, code_hmac, expires_at, max_attempts, created_at, last_sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("new-delete", "migration-user", "delete", "new-hmac", 10_000, 3, 2, 2);
    assert.equal(
      (db.prepare("SELECT purpose FROM otp_challenges WHERE id = ?").get("new-delete") as { purpose: string }).purpose,
      "delete",
    );
  } finally {
    db.close();
  }
});

test("account deletion endpoints require a fully authenticated session", async () => {
  const h = await createHarness();
  try {
    const request = await h.app.inject({
      method: "POST",
      url: "/auth/delete/request",
      payload: { currentPassword: "lantern-meadow-9" },
    });
    assert.equal(request.statusCode, 401);
    assert.equal(request.json().error.code, "SESSION_REQUIRED");

    const verify = await h.app.inject({
      method: "POST",
      url: "/auth/delete/verify",
      payload: { challengeId: "unknown", code: TEST_OTP },
    });
    assert.equal(verify.statusCode, 401);
    assert.equal(verify.json().error.code, "SESSION_REQUIRED");
  } finally {
    await h.close();
  }
});
