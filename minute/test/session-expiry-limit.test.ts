import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { InMemoryBreachChecker } from "../src/auth/breach-check.js";
import { loadAuthConfig, type AuthConfig } from "../src/auth/config.js";
import { DEVICE_COOKIE_NAME, SESSION_COOKIE_NAME } from "../src/auth/device.js";
import { InMemoryEmailSender } from "../src/auth/email/memory.js";
import { authPlugin } from "../src/auth/index.js";
import { closeDb, resetDbForTests } from "../src/db.js";

const DAY = 24 * 60 * 60 * 1000;
const START = 1_700_000_000_000;
const PASSWORD = "lantern-meadow-9";

type Harness = {
  app: FastifyInstance;
  db: ReturnType<typeof resetDbForTests>;
  email: InMemoryEmailSender;
  advance: (ms: number) => void;
  close: () => Promise<void>;
};

async function createHarness(overrides?: Partial<AuthConfig>): Promise<Harness> {
  const db = resetDbForTests(join(mkdtempSync(join(tmpdir(), "minute-expiry-")), "t.sqlite"));
  const email = new InMemoryEmailSender();
  let now = START;
  let seq = 0;
  const config: AuthConfig = { ...loadAuthConfig({ NODE_ENV: "test", AUTH_EMAIL_MODE: "memory" }), ...overrides };
  const randomInt = (max: number): number => (max === 1_000_000 ? 123_456 : seq++ % max);
  const rb = (size: number): Buffer => {
    seq += 1;
    const buf = Buffer.alloc(size);
    buf.writeUInt32BE(seq, 0);
    randomBytes(Math.max(0, size - 4)).copy(buf, 4);
    return buf;
  };
  const app = Fastify({ logger: false });
  await app.register(authPlugin, {
    db, config, emailSender: email, breachChecker: new InMemoryBreachChecker([]), now: () => now, randomInt, randomBytes: rb,
  });
  return {
    app, db, email,
    advance: (ms) => { now += ms; },
    close: async () => { await app.close(); closeDb(); },
  };
}

function otpFrom(text: string): string {
  const match = text.match(/^\d{6}$/m);
  assert.ok(match);
  return match[0];
}

function jar(res: { headers: Record<string, string | string[] | number | undefined> }): string {
  const raw = res.headers["set-cookie"];
  const out: string[] = [];
  for (const entry of Array.isArray(raw) ? raw : raw ? [String(raw)] : []) {
    const pair = String(entry).split(";")[0] ?? "";
    if (pair.startsWith(`${SESSION_COOKIE_NAME}=`) || pair.startsWith(`${DEVICE_COOKIE_NAME}=`)) out.push(pair);
  }
  return out.join("; ");
}

async function signUp(h: Harness): Promise<{ username: string; userId: string; cookie: string }> {
  const res = await h.app.inject({ method: "POST", url: "/auth/signup", payload: { email: "a@example.com", password: PASSWORD } });
  const code = otpFrom(h.email.sent.at(-1)!.textBody);
  const verify = await h.app.inject({ method: "POST", url: "/auth/signup/verify", payload: { challengeId: res.json().challengeId, code } });
  assert.equal(verify.statusCode, 200);
  const row = h.db.prepare("SELECT id, username FROM users WHERE email = 'a@example.com'").get() as { id: string; username: string };
  return { username: row.username, userId: row.id, cookie: jar(verify) };
}

/** Logs in from a brand new device (no device cookie). */
async function loginNewDevice(h: Harness, username: string): Promise<{ status: number; cookie: string; body: { error?: { code: string } } }> {
  const start = await h.app.inject({ method: "POST", url: "/auth/login", payload: { identifier: username, password: PASSWORD } });
  assert.equal(start.statusCode, 200);
  const code = otpFrom(h.email.sent.at(-1)!.textBody);
  const res = await h.app.inject({ method: "POST", url: "/auth/login/verify", payload: { challengeId: start.json().challengeId, code } });
  return { status: res.statusCode, cookie: jar(res), body: res.json() };
}

function rows(h: Harness, userId: string): Array<{ revoked_at: number | null; revoked_reason: string | null }> {
  return h.db.prepare("SELECT revoked_at, revoked_reason FROM sessions WHERE user_id = ? ORDER BY created_at, rowid").all(userId) as Array<{ revoked_at: number | null; revoked_reason: string | null }>;
}

test("idle-expired sessions no longer lock out a new device", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h);
    await loginNewDevice(h, a.username);
    h.advance(31 * DAY);
    const third = await loginNewDevice(h, a.username);
    assert.equal(third.status, 200);
    const sessions = rows(h, a.userId);
    assert.deepEqual(sessions.map((s) => s.revoked_reason), ["idle", "idle", null]);
  } finally { await h.close(); }
});

test("sessions past the maximum age no longer count, even if used recently", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h);
    await loginNewDevice(h, a.username);
    h.advance(91 * DAY);
    h.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").run(START + 91 * DAY - 1000, a.userId);
    const third = await loginNewDevice(h, a.username);
    assert.equal(third.status, 200);
    assert.deepEqual(rows(h, a.userId).map((s) => s.revoked_reason), ["max_age", "max_age", null]);
  } finally { await h.close(); }
});

test("valid sessions still count and block a third device", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h);
    await loginNewDevice(h, a.username);
    h.advance(DAY);
    const third = await loginNewDevice(h, a.username);
    assert.equal(third.status, 403);
    assert.equal(third.body.error?.code, "DEVICE_LIMIT_REACHED");
    assert.equal(rows(h, a.userId).filter((s) => s.revoked_at === null).length, 2);
  } finally { await h.close(); }
});

test("one expired and one valid session leave room for a new device", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h);
    const b = await loginNewDevice(h, a.username);
    h.advance(20 * DAY);
    assert.equal((await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: b.cookie } })).statusCode, 200);
    h.advance(15 * DAY);
    const third = await loginNewDevice(h, a.username);
    assert.equal(third.status, 200);
    assert.deepEqual(rows(h, a.userId).map((s) => s.revoked_reason), ["idle", null, null]);
  } finally { await h.close(); }
});

test("GET /auth/devices leaves out expired sessions", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h);
    const b = await loginNewDevice(h, a.username);
    h.advance(20 * DAY);
    assert.equal((await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: b.cookie } })).statusCode, 200);
    h.advance(15 * DAY);
    const list = await h.app.inject({ method: "GET", url: "/auth/devices", headers: { cookie: b.cookie } });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().devices.length, 1);
    assert.equal(list.json().devices[0].current, true);
  } finally { await h.close(); }
});

test("an old cookie of a cleaned-up session still gets the expired message", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h);
    h.advance(31 * DAY);
    await loginNewDevice(h, a.username);
    const res = await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: a.cookie } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error.code, "SESSION_EXPIRED");
    assert.equal(res.json().error.reason, "idle");
  } finally { await h.close(); }
});

test("evict_oldest mode does not evict a valid session while expired ones are free", async () => {
  const h = await createHarness({ deviceLimitMode: "evict_oldest" });
  try {
    const a = await signUp(h);
    const b = await loginNewDevice(h, a.username);
    h.advance(20 * DAY);
    await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: b.cookie } });
    h.advance(15 * DAY);
    const sentBefore = h.email.sent.length;
    const third = await loginNewDevice(h, a.username);
    assert.equal(third.status, 200);
    assert.deepEqual(rows(h, a.userId).map((s) => s.revoked_reason), ["idle", null, null]);
    assert.equal(h.email.sent.slice(sentBefore).some((m) => /signed out/i.test(m.subject + m.textBody)), false, "no eviction notice");
  } finally { await h.close(); }
});
