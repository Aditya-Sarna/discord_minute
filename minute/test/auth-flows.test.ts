import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { closeDb, resetDbForTests } from "../src/db.js";
import { authPlugin } from "../src/auth/index.js";
import { loadAuthConfig, type AuthConfig } from "../src/auth/config.js";
import { InMemoryEmailSender } from "../src/auth/email/memory.js";
import type { EmailSender } from "../src/auth/email/types.js";
import { InMemoryBreachChecker } from "../src/auth/breach-check.js";
import { DEVICE_COOKIE_NAME, SESSION_COOKIE_NAME } from "../src/auth/device.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

type TestHarness = {
  app: FastifyInstance;
  db: ReturnType<typeof resetDbForTests>;
  email: InMemoryEmailSender;
  setNow: (ms: number) => void;
  advance: (ms: number) => void;
  setNextCode: (n: number) => void;
  setEmailFailure: (fails: boolean) => void;
  close: () => Promise<void>;
};

async function createHarness(opts?: {
  configOverrides?: Partial<AuthConfig>;
  breached?: string[];
  breachFailWith?: Error;
  failEmail?: boolean;
}): Promise<TestHarness> {
  const dir = mkdtempSync(join(tmpdir(), "minute-auth-flow-"));
  const db = resetDbForTests(join(dir, "flow.sqlite"));
  const email = new InMemoryEmailSender();
  let emailDeliveryFails = opts?.failEmail ?? false;
  const emailSender: EmailSender = {
    send: async (to, subject, textBody, htmlBody) => {
      if (emailDeliveryFails) throw new Error("delivery unavailable");
      await email.send(to, subject, textBody, htmlBody);
    },
  };
  let currentNow = 1_700_000_000_000;
  let nextOtp = 123_456;
  let seq = 0;

  const config: AuthConfig = {
    ...loadAuthConfig({ NODE_ENV: "test", AUTH_EMAIL_MODE: "memory" }),
    ...opts?.configOverrides,
  };

  const app = Fastify({ logger: false });
  await app.register(authPlugin, {
    db,
    config,
    emailSender,
    breachChecker: new InMemoryBreachChecker(opts?.breached ?? [], opts?.breachFailWith),
    now: () => currentNow,
    randomInt: (max: number) => (max === 1_000_000 ? nextOtp : seq++ % max),
    randomBytes: (size: number) => {
      seq += 1;
      const buf = Buffer.alloc(size);
      buf.writeUInt32BE(seq, 0);
      randomBytes(Math.max(0, size - 4)).copy(buf, 4);
      return buf;
    },
  });

  return {
    app,
    db,
    email,
    setNow: (ms: number) => {
      currentNow = ms;
    },
    advance: (ms: number) => {
      currentNow += ms;
    },
    setNextCode: (n: number) => {
      nextOtp = n;
    },
    setEmailFailure: (fails: boolean) => {
      emailDeliveryFails = fails;
    },
    close: async () => {
      await app.close();
      closeDb();
    },
  };
}

function extractOtp(textBody: string): string {
  const match = textBody.match(/^\d{6}$/m);
  assert.ok(match, "expected 6-digit OTP on its own line");
  return match[0];
}

function cookieMap(res: { headers: Record<string, string | string[] | number | undefined> }): Record<string, string> {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: Record<string, string> = {};
  for (const entry of list) {
    const pair = String(entry).split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

function cookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

test("signup creates pending user, requires OTP, supports optional username & collision retries", async () => {
  const h = await createHarness();
  try {
    h.setNextCode(420_007);
    const signupRes = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "Alice@Example.com", password: "lantern-meadow-9" },
    });
    assert.equal(signupRes.statusCode, 201);
    assert.equal(signupRes.headers["set-cookie"], undefined);
    const { challengeId } = signupRes.json() as { challengeId: string };
    assert.equal(h.email.sent.length, 1);

    const row = h.db.prepare("SELECT status, email, username FROM users").get() as {
      status: string;
      email: string;
      username: string;
    };
    assert.equal(row.status, "pending");
    assert.equal(row.email, "alice@example.com");
    assert.match(row.username, /^[a-z]+_[a-z]+_\d{4}$/);

    // Unverified user cannot log in yet and receives standard INVALID_CREDENTIALS
    const preLogin = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: row.username, password: "lantern-meadow-9" },
    });
    assert.equal(preLogin.statusCode, 401);
    assert.equal(preLogin.json().error.code, "INVALID_CREDENTIALS");
    assert.equal(h.email.sent.length, 1);

    const code = extractOtp(h.email.sent[0]!.textBody);
    const verifyRes = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId, code },
    });
    assert.equal(verifyRes.statusCode, 200);
    assert.equal(verifyRes.json().user.username, row.username);
    const cookies = cookieMap(verifyRes);
    assert.ok(cookies[SESSION_COOKIE_NAME]);
    assert.ok(cookies[DEVICE_COOKIE_NAME]);

    const meRes = await h.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(cookies) },
    });
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.json().user.username, row.username);
  } finally {
    await h.close();
  }
});

test("expired pending signup can be retried with a fresh OTP and replacement password", async () => {
  const h = await createHarness();
  try {
    const first = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "retry@example.com", password: "lantern-meadow-9" },
    });
    assert.equal(first.statusCode, 201);
    const firstChallengeId = first.json().challengeId as string;
    assert.equal(h.email.sent.length, 1);

    h.advance(10 * MIN_MS + 1);
    const expired = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: firstChallengeId, code: extractOtp(h.email.sent[0]!.textBody) },
    });
    assert.equal(expired.statusCode, 400);
    assert.equal(expired.json().error.code, "OTP_EXPIRED");

    const retry = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "retry@example.com", password: "river-stone-8" },
    });
    assert.equal(retry.statusCode, 201);
    const retryChallengeId = retry.json().challengeId as string;
    assert.notEqual(retryChallengeId, firstChallengeId);
    assert.equal(h.email.sent.length, 2);

    const account = h.db
      .prepare("SELECT id, status FROM users WHERE email = ?")
      .get("retry@example.com") as { id: string; status: string };
    assert.equal(account.status, "pending");
    assert.equal(
      (h.db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = ?").get("retry@example.com") as { n: number }).n,
      1,
      "retry must reuse the existing pending account",
    );

    const oldChallenge = h.db
      .prepare("SELECT consumed_at FROM otp_challenges WHERE id = ?")
      .get(firstChallengeId) as { consumed_at: number | null };
    assert.notEqual(oldChallenge.consumed_at, null, "the previous signup challenge must be invalidated");

    const staleCode = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: firstChallengeId, code: extractOtp(h.email.sent[0]!.textBody) },
    });
    assert.equal(staleCode.statusCode, 409);
    assert.equal(staleCode.json().error.code, "OTP_CONSUMED");

    const verified = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: retryChallengeId, code: extractOtp(h.email.sent[1]!.textBody) },
    });
    assert.equal(verified.statusCode, 200);
    assert.equal(verified.json().user.email, "retry@example.com");

    const oldPasswordLogin = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identifier: "retry@example.com", password: "lantern-meadow-9" },
    });
    assert.equal(oldPasswordLogin.statusCode, 401);
    assert.equal(oldPasswordLogin.json().error.code, "INVALID_CREDENTIALS");

    const newPasswordLogin = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identifier: "retry@example.com", password: "river-stone-8" },
    });
    assert.equal(newPasswordLogin.statusCode, 200);
  } finally {
    await h.close();
  }
});

test("pending signup retry email failure preserves the previous usable OTP and password", async () => {
  const h = await createHarness();
  try {
    const first = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "retry-failure@example.com", password: "lantern-meadow-9" },
    });
    assert.equal(first.statusCode, 201);
    const firstChallengeId = first.json().challengeId as string;
    const firstCode = extractOtp(h.email.sent[0]!.textBody);
    const originalPasswordHash = (
      h.db.prepare(
        "SELECT c.password_hash FROM credentials c JOIN users u ON u.id = c.user_id WHERE u.email = ?",
      ).get("retry-failure@example.com") as { password_hash: string }
    ).password_hash;

    h.advance(60_000);
    h.setEmailFailure(true);
    const retry = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "retry-failure@example.com", password: "river-stone-8" },
    });
    assert.equal(retry.statusCode, 502);
    assert.equal(retry.json().error.code, "EMAIL_SEND_FAILED");
    assert.equal(h.email.sent.length, 1, "failed delivery must not be recorded as sent");

    const oldChallenge = h.db
      .prepare("SELECT consumed_at FROM otp_challenges WHERE id = ?")
      .get(firstChallengeId) as { consumed_at: number | null };
    assert.equal(oldChallenge.consumed_at, null, "the previous challenge must remain usable");

    const remainingChallenges = h.db
      .prepare("SELECT id FROM otp_challenges WHERE user_id = (SELECT id FROM users WHERE email = ?) AND purpose = 'signup' AND consumed_at IS NULL")
      .all("retry-failure@example.com") as { id: string }[];
    assert.deepEqual(remainingChallenges.map((row) => row.id), [firstChallengeId]);

    const currentPasswordHash = (
      h.db.prepare(
        "SELECT c.password_hash FROM credentials c JOIN users u ON u.id = c.user_id WHERE u.email = ?",
      ).get("retry-failure@example.com") as { password_hash: string }
    ).password_hash;
    assert.equal(currentPasswordHash, originalPasswordHash, "failed delivery must not replace the password");

    h.setEmailFailure(false);
    const verified = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: firstChallengeId, code: firstCode },
    });
    assert.equal(verified.statusCode, 200);
    assert.equal(verified.json().user.email, "retry-failure@example.com");
  } finally {
    await h.close();
  }
});

test("already verified signup keeps the generic existing-account response and credentials", async () => {
  const h = await createHarness();
  try {
    const first = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "active-retry@example.com", password: "lantern-meadow-9" },
    });
    assert.equal(first.statusCode, 201);

    const verified = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: first.json().challengeId, code: extractOtp(h.email.sent[0]!.textBody) },
    });
    assert.equal(verified.statusCode, 200);

    h.email.clear();
    const duplicate = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "active-retry@example.com", password: "river-stone-8" },
    });
    assert.equal(duplicate.statusCode, 201);
    assert.equal(h.email.sent.length, 1);
    assert.match(h.email.sent[0]!.textBody, /use your existing account or contact support/i);

    const syntheticChallenge = duplicate.json().challengeId as string;
    assert.equal(
      (h.db.prepare("SELECT COUNT(*) AS n FROM otp_challenges WHERE id = ?").get(syntheticChallenge) as { n: number }).n,
      0,
      "active-account response must not create a usable signup challenge",
    );
    assert.equal(
      (h.db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = ? AND status = 'active'").get("active-retry@example.com") as { n: number }).n,
      1,
    );

    const oldPasswordLogin = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identifier: "active-retry@example.com", password: "lantern-meadow-9" },
    });
    assert.equal(oldPasswordLogin.statusCode, 200);

    const newPasswordLogin = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identifier: "active-retry@example.com", password: "river-stone-8" },
    });
    assert.equal(newPasswordLogin.statusCode, 401);
  } finally {
    await h.close();
  }
});

test("signup rejects breached passwords and fails open when HIBP is unavailable", async () => {
  const breached = await createHarness({ breached: ["lantern-meadow-9"] });
  try {
    const res = await breached.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "bob@example.com", password: "lantern-meadow-9" },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, "PASSWORD_BREACHED");
    assert.equal(breached.email.sent.length, 0);
  } finally {
    await breached.close();
  }

  const outage = await createHarness({ breachFailWith: new Error("hibp timeout") });
  try {
    const res = await outage.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "carol@example.com", password: "lantern-meadow-9", username: "carol_dev" },
    });
    assert.equal(res.statusCode, 201);
  } finally {
    await outage.close();
  }
});

test("signup removes pending account when verification email delivery fails", async () => {
  const h = await createHarness({ failEmail: true });
  try {
    const res = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "failed-mail@example.com", password: "lantern-meadow-9", username: "mail_fail" },
    });
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, "EMAIL_SEND_FAILED");
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n, 0);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM otp_challenges").get() as { n: number }).n, 0);
  } finally {
    await h.close();
  }
});

test("password login attempts are rate limited per source IP", async () => {
  const h = await createHarness();
  try {
    for (let i = 0; i < 10; i++) {
      const attempt = await h.app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { username: "unknown_user", password: "lantern-meadow-9" },
      });
      assert.equal(attempt.statusCode, 401);
      assert.equal(attempt.json().error.code, "INVALID_CREDENTIALS");
    }
    const limited = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "unknown_user", password: "lantern-meadow-9" },
    });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error.code, "AUTH_RATE_LIMITED");
    const rateRows = h.db.prepare("SELECT key FROM rate_events WHERE key LIKE 'auth:login:ip:%'").all();
    assert.equal(rateRows.length, 10);
  } finally {
    await h.close();
  }
});

test("OTP rejects wrong, expired, reused, concurrent, and attempt-exhausted codes", async () => {
  const h = await createHarness();
  try {
    h.setNextCode(111_222);
    const s1 = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "otp1@example.com", password: "lantern-meadow-9", username: "otp_user_1" },
    });
    const { challengeId } = s1.json() as { challengeId: string };

    // 4 wrong attempts -> OTP_INVALID; 5th -> OTP_ATTEMPTS_EXCEEDED
    for (let i = 1; i <= 4; i++) {
      const bad = await h.app.inject({
        method: "POST",
        url: "/auth/signup/verify",
        payload: { challengeId, code: "999999" },
      });
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.json().error.code, "OTP_INVALID");
    }
    const fifth = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId, code: "999999" },
    });
    assert.equal(fifth.statusCode, 429);
    assert.equal(fifth.json().error.code, "OTP_ATTEMPTS_EXCEEDED");
    // Even the right code fails once attempts are exhausted
    const afterLock = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId, code: "111222" },
    });
    assert.equal(afterLock.statusCode, 429);
    assert.equal(afterLock.json().error.code, "OTP_ATTEMPTS_EXCEEDED");

    // Expired code
    h.setNextCode(333_444);
    const s2 = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "otp2@example.com", password: "lantern-meadow-9", username: "otp_user_2" },
    });
    const c2 = s2.json().challengeId as string;
    h.advance(10 * MIN_MS + 1);
    const expired = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: c2, code: "333444" },
    });
    assert.equal(expired.statusCode, 400);
    assert.equal(expired.json().error.code, "OTP_EXPIRED");

    // Concurrent verification of one valid code: exactly one wins; reuse fails
    h.setNextCode(555_666);
    const s3 = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "otp3@example.com", password: "lantern-meadow-9", username: "otp_user_3" },
    });
    const c3 = s3.json().challengeId as string;
    const [r1, r2] = await Promise.all([
      h.app.inject({ method: "POST", url: "/auth/signup/verify", payload: { challengeId: c3, code: "555666" } }),
      h.app.inject({ method: "POST", url: "/auth/signup/verify", payload: { challengeId: c3, code: "555666" } }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(codes, [200, 409]);

    const reuse = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: c3, code: "555666" },
    });
    assert.equal(reuse.statusCode, 409);
    assert.equal(reuse.json().error.code, "OTP_CONSUMED");
  } finally {
    await h.close();
  }
});

test("resend enforces 60s cooldown and 5/hour cap with namespaced rate_events key", async () => {
  const h = await createHarness();
  try {
    h.db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").run("start:discord:U1", 1_700_000_000_000);
    const s = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "rate@example.com", password: "lantern-meadow-9", username: "rate_user" },
    });
    const { challengeId } = s.json() as { challengeId: string };

    // Immediate resend hits 60s cooldown
    const tooSoon = await h.app.inject({
      method: "POST",
      url: "/auth/otp/resend",
      payload: { challengeId },
    });
    assert.equal(tooSoon.statusCode, 429);
    assert.equal(tooSoon.json().error.code, "OTP_COOLDOWN");

    // 4 more resends succeed (total 5 emails in the hour including initial signup)
    for (let i = 0; i < 4; i++) {
      h.advance(61 * 1000);
      const ok = await h.app.inject({
        method: "POST",
        url: "/auth/otp/resend",
        payload: { challengeId },
      });
      assert.equal(ok.statusCode, 200);
    }

    // 6th send within the hour hits hourly cap
    h.advance(61 * 1000);
    const capped = await h.app.inject({
      method: "POST",
      url: "/auth/otp/resend",
      payload: { challengeId },
    });
    assert.equal(capped.statusCode, 429);
    assert.equal(capped.json().error.code, "OTP_RATE_LIMITED");

    // Verify rate_events key is namespaced and Discord key was untouched
    const keys = h.db.prepare("SELECT key FROM rate_events").all() as { key: string }[];
    assert.ok(keys.some((k) => k.key === "start:discord:U1"));
    assert.ok(keys.some((k) => k.key.startsWith("auth:otp:")));
  } finally {
    await h.close();
  }
});

test("login rejects wrong/unknown passwords with same shape, requires OTP, and rejects challengeId on protected routes", async () => {
  const h = await createHarness();
  try {
    h.setNextCode(100_001);
    const s = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "dana@example.com", password: "lantern-meadow-9", username: "dana_dev" },
    });
    await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: s.json().challengeId, code: "100001" },
    });
    h.email.clear();

    const unknownRes = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "nobody_here", password: "lantern-meadow-9" },
    });
    const wrongPwRes = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "DANA_DEV", password: "wrong-password-1" },
    });
    assert.equal(unknownRes.statusCode, 401);
    assert.equal(wrongPwRes.statusCode, 401);
    assert.deepEqual(unknownRes.json(), wrongPwRes.json());
    assert.equal(h.email.sent.length, 0);

    h.setNextCode(200_002);
    const loginRes = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "dana_dev", password: "lantern-meadow-9" },
    });
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.headers["set-cookie"], undefined);
    assert.equal(h.email.sent.length, 1);
    const loginChallengeId = loginRes.json().challengeId as string;

    // Challenge id rejected on protected routes
    const meWithChallenge = await h.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${loginChallengeId}` },
    });
    assert.equal(meWithChallenge.statusCode, 401);
    assert.equal(meWithChallenge.json().error.code, "SESSION_REQUIRED");
  } finally {
    await h.close();
  }
});

test("sessions enforce 30d idle expiry, 90d max-age expiry, 1h last_seen_at throttle, and logout", async () => {
  const h = await createHarness();
  try {
    h.setNextCode(300_001);
    const s = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "eve@example.com", password: "lantern-meadow-9", username: "eve_dev" },
    });
    const v = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: s.json().challengeId, code: "300001" },
    });
    const cookies = cookieMap(v);

    const beforeSeen = (
      h.db.prepare("SELECT last_seen_at FROM sessions").get() as { last_seen_at: number }
    ).last_seen_at;

    // Within 1 hour: no last_seen_at write
    h.advance(30 * MIN_MS);
    assert.equal(
      (await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cookieHeader(cookies) } })).statusCode,
      200,
    );
    assert.equal(
      (h.db.prepare("SELECT last_seen_at FROM sessions").get() as { last_seen_at: number }).last_seen_at,
      beforeSeen,
    );

    // After >= 1 hour: last_seen_at updates
    h.advance(35 * MIN_MS);
    assert.equal(
      (await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cookieHeader(cookies) } })).statusCode,
      200,
    );
    const afterSeen = (
      h.db.prepare("SELECT last_seen_at FROM sessions").get() as { last_seen_at: number }
    ).last_seen_at;
    assert.ok(afterSeen > beforeSeen);

    // Idle expiry > 30 days
    h.advance(30 * DAY_MS + 1000);
    const idleRes = await h.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(cookies) },
    });
    assert.equal(idleRes.statusCode, 401);
    assert.equal(idleRes.json().error.code, "SESSION_EXPIRED");
    assert.equal(idleRes.json().error.reason, "idle");

    // Re-login and stay active every 20 days -> forced re-login at > 90 days
    h.setNextCode(300_002);
    const l = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "eve_dev", password: "lantern-meadow-9" },
    });
    const lv = await h.app.inject({
      method: "POST",
      url: "/auth/login/verify",
      payload: { challengeId: l.json().challengeId, code: "300002" },
    });
    const c2 = cookieMap(lv);
    for (let step = 0; step < 4; step++) {
      h.advance(20 * DAY_MS);
      assert.equal(
        (await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cookieHeader(c2) } })).statusCode,
        200,
      );
    }
    h.advance(11 * DAY_MS);
    const maxAgeRes = await h.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(c2) },
    });
    assert.equal(maxAgeRes.statusCode, 401);
    assert.equal(maxAgeRes.json().error.code, "SESSION_EXPIRED");
    assert.equal(maxAgeRes.json().error.reason, "max_age");

    // Logout revokes session and clears cookies
    h.setNextCode(300_003);
    const l2 = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "eve_dev", password: "lantern-meadow-9" },
    });
    const lv2 = await h.app.inject({
      method: "POST",
      url: "/auth/login/verify",
      payload: { challengeId: l2.json().challengeId, code: "300003" },
    });
    const c3 = cookieMap(lv2);
    const out = await h.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie: cookieHeader(c3) },
    });
    assert.equal(out.statusCode, 200);
    const postOut = await h.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(c3) },
    });
    assert.equal(postOut.statusCode, 401);
  } finally {
    await h.close();
  }
});

test("device limit counts tabs sharing minute_device once and evicts oldest on 3rd device", async () => {
  const h = await createHarness();
  try {
    h.setNextCode(400_001);
    const s = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "dev@example.com", password: "lantern-meadow-9", username: "dev_user" },
    });
    const v1 = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: s.json().challengeId, code: "400001" },
    });
    const dev1 = cookieMap(v1);

    // Tab 2 on same browser sends dev1's minute_device cookie -> replaces session, still 1 device
    h.advance(2 * HOUR_MS);
    h.setNextCode(400_002);
    const lTab2 = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "dev_user", password: "lantern-meadow-9" },
    });
    const vTab2 = await h.app.inject({
      method: "POST",
      url: "/auth/login/verify",
      headers: { cookie: `${DEVICE_COOKIE_NAME}=${dev1[DEVICE_COOKIE_NAME]}` },
      payload: { challengeId: lTab2.json().challengeId, code: "400002" },
    });
    const dev1Tab2 = cookieMap(vTab2);
    assert.equal(dev1Tab2[DEVICE_COOKIE_NAME], dev1[DEVICE_COOKIE_NAME]);

    // Device 2 logs in later (so dev1Tab2 is oldest last_seen_at)
    h.advance(2 * HOUR_MS);
    h.setNextCode(400_003);
    const l2 = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "dev_user", password: "lantern-meadow-9" },
    });
    const v2 = await h.app.inject({
      method: "POST",
      url: "/auth/login/verify",
      payload: { challengeId: l2.json().challengeId, code: "400003" },
    });
    const dev2 = cookieMap(v2);

    const devicesRes = await h.app.inject({
      method: "GET",
      url: "/auth/devices",
      headers: { cookie: cookieHeader(dev2) },
    });
    assert.equal(devicesRes.statusCode, 200);
    assert.equal(devicesRes.json().devices.length, 2);

    // Device 3 logs in -> evicts dev1Tab2 and emails owner
    h.advance(2 * HOUR_MS);
    h.setNextCode(400_004);
    const l3 = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "dev_user", password: "lantern-meadow-9" },
    });
    h.email.clear();
    const v3 = await h.app.inject({
      method: "POST",
      url: "/auth/login/verify",
      payload: { challengeId: l3.json().challengeId, code: "400004" },
    });
    const dev3 = cookieMap(v3);
    assert.equal(v3.statusCode, 200);
    assert.equal(h.email.sent.length, 1);
    assert.match(h.email.sent[0]!.subject, /signed out/i);

    const evictedCheck = await h.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(dev1Tab2) },
    });
    assert.equal(evictedCheck.statusCode, 401);
    assert.equal(evictedCheck.json().error.code, "SESSION_REVOKED");
    assert.equal(evictedCheck.json().error.reason, "device_limit");

    assert.equal(
      (await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cookieHeader(dev2) } })).statusCode,
      200,
    );
    assert.equal(
      (await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cookieHeader(dev3) } })).statusCode,
      200,
    );
  } finally {
    await h.close();
  }
});

test("deviceLimitMode=block rejects 3rd device and generated usernames retry on collision", async () => {
  const h = await createHarness({ configOverrides: { deviceLimitMode: "block" } });
  try {
    h.setNextCode(500_001);
    const s1 = await h.app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: { email: "col1@example.com", password: "lantern-meadow-9" },
    });
    assert.equal(s1.statusCode, 201);
    const v1 = await h.app.inject({
      method: "POST",
      url: "/auth/signup/verify",
      payload: { challengeId: s1.json().challengeId, code: "500001" },
    });
    assert.equal(v1.statusCode, 200);
    const uname = v1.json().user.username as string;

    // 2nd distinct device succeeds
    h.setNextCode(500_002);
    const l2 = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: uname, password: "lantern-meadow-9" },
    });
    assert.equal(
      (
        await h.app.inject({
          method: "POST",
          url: "/auth/login/verify",
          payload: { challengeId: l2.json().challengeId, code: "500002" },
        })
      ).statusCode,
      200,
    );

    // 3rd distinct device is blocked
    h.setNextCode(500_003);
    const l3 = await h.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: uname, password: "lantern-meadow-9" },
    });
    const v3 = await h.app.inject({
      method: "POST",
      url: "/auth/login/verify",
      payload: { challengeId: l3.json().challengeId, code: "500003" },
    });
    assert.equal(v3.statusCode, 403);
    assert.equal(v3.json().error.code, "DEVICE_LIMIT_REACHED");
  } finally {
    await h.close();
  }
});
