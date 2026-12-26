import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { InMemoryBreachChecker } from "../src/auth/breach-check.js";
import { initAuthSchema } from "../src/auth/auth-schema.js";
import { loadAuthConfig, type AuthConfig } from "../src/auth/config.js";
import { DEVICE_COOKIE_NAME, SESSION_COOKIE_NAME } from "../src/auth/device.js";
import { InMemoryEmailSender } from "../src/auth/email/memory.js";
import { formatUtcDateTime } from "../src/auth/inactive-email.js";
import { runInactivityPass } from "../src/auth/inactivity-job.js";
import { authPlugin } from "../src/auth/index.js";
import type { AuthDeps } from "../src/auth/types.js";
import { closeDb, resetDbForTests } from "../src/db.js";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const START = 1_700_000_000_000;
const PASSWORD = "lantern-meadow-9";

type Harness = {
  app: FastifyInstance;
  db: ReturnType<typeof resetDbForTests>;
  email: InMemoryEmailSender;
  deps: AuthDeps;
  state: { failEmail: boolean };
  setNow: (ms: number) => void;
  advance: (ms: number) => void;
  close: () => Promise<void>;
};

async function createHarness(overrides?: Partial<AuthConfig>): Promise<Harness> {
  const db = resetDbForTests(join(mkdtempSync(join(tmpdir(), "minute-inactive-")), "t.sqlite"));
  const email = new InMemoryEmailSender();
  const state = { failEmail: false };
  const emailSender = {
    send: async (to: string, subject: string, text: string, html: string): Promise<void> => {
      if (state.failEmail) throw new Error("delivery unavailable");
      await email.send(to, subject, text, html);
    },
  };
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
  const breachChecker = new InMemoryBreachChecker([]);
  const app = Fastify({ logger: false });
  await app.register(authPlugin, { db, config, emailSender, breachChecker, now: () => now, randomInt, randomBytes: rb });
  const deps: AuthDeps = { db, config, emailSender, breachChecker, now: () => now, randomInt, randomBytes: rb };
  return {
    app, db, email, deps, state,
    setNow: (ms) => { now = ms; },
    advance: (ms) => { now += ms; },
    close: async () => { await app.close(); closeDb(); },
  };
}

function otpFrom(text: string): string {
  const match = text.match(/^\d{6}$/m);
  assert.ok(match);
  return match[0];
}

function cookies(res: { headers: Record<string, string | string[] | number | undefined> }): Record<string, string> {
  const raw = res.headers["set-cookie"];
  const out: Record<string, string> = {};
  for (const entry of Array.isArray(raw) ? raw : raw ? [String(raw)] : []) {
    const pair = String(entry).split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

async function signUp(h: Harness, address: string): Promise<{ id: string; username: string; cookie: string }> {
  const res = await h.app.inject({ method: "POST", url: "/auth/signup", payload: { email: address, password: PASSWORD } });
  assert.equal(res.statusCode, 201);
  const code = otpFrom(h.email.sent.at(-1)!.textBody);
  const verify = await h.app.inject({ method: "POST", url: "/auth/signup/verify", payload: { challengeId: res.json().challengeId, code } });
  assert.equal(verify.statusCode, 200);
  const jar = cookies(verify);
  const row = h.db.prepare("SELECT id, username FROM users WHERE email = ?").get(address) as { id: string; username: string };
  return { ...row, cookie: `${SESSION_COOKIE_NAME}=${jar[SESSION_COOKIE_NAME]}; ${DEVICE_COOKIE_NAME}=${jar[DEVICE_COOKIE_NAME]}` };
}

async function startLogin(h: Harness, username: string, password: string): Promise<{ status: number; challengeId?: string }> {
  const res = await h.app.inject({ method: "POST", url: "/auth/login", payload: { identifier: username, password } });
  return { status: res.statusCode, challengeId: res.statusCode === 200 || res.statusCode === 201 ? res.json().challengeId : undefined };
}

async function fullLogin(h: Harness, username: string): Promise<void> {
  const started = await startLogin(h, username, PASSWORD);
  assert.ok(started.challengeId);
  const code = otpFrom(h.email.sent.at(-1)!.textBody);
  const res = await h.app.inject({ method: "POST", url: "/auth/login/verify", payload: { challengeId: started.challengeId, code } });
  assert.equal(res.statusCode, 200);
}

type Row = { last: number | null; deact: number | null; res: number | null; sent: number | null; due: number | null; status: string };
function lifecycle(h: Harness, id: string): Row | undefined {
  return h.db.prepare(
    `SELECT last_successful_signin_at AS last, deactivated_at AS deact, inactivity_warning_reserved_at AS res,
            inactivity_warning_sent_at AS sent, deletion_due_at AS due, status FROM users WHERE id = ?`,
  ).get(id) as Row | undefined;
}

function warnings(h: Harness): number {
  return h.email.sent.filter((m) => /will be deleted unless you sign in/.test(m.subject)).length;
}

function insertActiveUser(h: Harness, id: string, address: string, createdAt: number): void {
  h.db.prepare(
    "INSERT INTO users (id, username, email, email_verified_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
  ).run(id, `user_${id}`, address, createdAt, createdAt, createdAt);
}

test("last sign-in is stored only after the 6-digit code is verified", async () => {
  const h = await createHarness();
  try {
    const user = await signUp(h, "a@example.com");
    assert.equal(lifecycle(h, user.id)!.last, START);
    h.advance(DAY);
    assert.equal((await startLogin(h, user.username, "wrong-password-1")).status, 401);
    assert.equal(lifecycle(h, user.id)!.last, START);
    assert.ok((await startLogin(h, user.username, PASSWORD)).challengeId);
    assert.equal(lifecycle(h, user.id)!.last, START, "unused code must not count");
    await fullLogin(h, user.username);
    assert.equal(lifecycle(h, user.id)!.last, START + DAY);
  } finally { await h.close(); }
});

test("one year without a successful sign-in deactivates, ends sessions and keeps identity", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h, "a@example.com");
    h.db.prepare("INSERT INTO oauth_identities (provider, provider_user_id, user_id, email_verified) VALUES ('github', 'gh-1', ?, 1)").run(a.id);
    h.advance(200 * DAY);
    const b = await signUp(h, "b@example.com");
    h.db.prepare("INSERT INTO users (id, username, email, status, created_at, updated_at) VALUES ('c', 'pending_c', 'c@example.com', 'pending', ?, ?)").run(START - 400 * DAY, START - 400 * DAY);
    h.advance(166 * DAY);
    const hashBefore = h.db.prepare("SELECT password_hash FROM credentials WHERE user_id = ?").get(a.id);

    const summary = await runInactivityPass(h.deps, "t1");
    assert.equal(summary.deactivated, 1);
    assert.equal(lifecycle(h, a.id)!.deact, START + 366 * DAY);
    assert.equal(lifecycle(h, a.id)!.status, "active");
    assert.equal(lifecycle(h, b.id)!.deact, null);
    assert.equal(lifecycle(h, "c")!.deact, null, "pending accounts are not affected");
    const live = h.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL").get(a.id) as { n: number };
    assert.equal(live.n, 0);
    const reason = h.db.prepare("SELECT revoked_reason AS r FROM sessions WHERE user_id = ?").get(a.id) as { r: string };
    assert.equal(reason.r, "inactive_deactivated");
    const me = await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: a.cookie } });
    assert.equal(me.statusCode, 401);
    assert.equal((h.db.prepare("SELECT username FROM users WHERE id = ?").get(a.id) as { username: string }).username, a.username);
    assert.deepEqual(h.db.prepare("SELECT password_hash FROM credentials WHERE user_id = ?").get(a.id), hashBefore);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM oauth_identities WHERE user_id = ?").get(a.id) as { n: number }).n, 1);
  } finally { await h.close(); }
});

test("one warning: reserved, sent, then marked with the 14 days counted from the send", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h, "a@example.com");
    h.advance(366 * DAY);
    const summary = await runInactivityPass(h.deps, "t2");
    assert.equal(summary.warnings.sent, 1);
    const row = lifecycle(h, a.id)!;
    assert.equal(row.res, null);
    assert.equal(row.sent, START + 366 * DAY);
    assert.equal(row.due, row.sent! + 14 * DAY);
    const mail = h.email.sent.filter((m) => /deleted unless you sign in/.test(m.subject));
    assert.equal(mail.length, 1);
    assert.equal(mail[0]!.to, "a@example.com");
    assert.match(mail[0]!.textBody, new RegExp(formatUtcDateTime(row.due!)));
    for (const body of [mail[0]!.textBody, mail[0]!.htmlBody]) {
      assert.doesNotMatch(body, /\b\d{6}\b/);
      assert.doesNotMatch(body, /https?:\/\//);
    }
    h.advance(3 * DAY);
    await runInactivityPass(h.deps, "t2b");
    assert.equal(warnings(h), 1, "never a second warning");
  } finally { await h.close(); }
});

test("a failed send clears the reservation and is retried; the 14 days start at the successful send", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h, "a@example.com");
    h.advance(366 * DAY);
    h.state.failEmail = true;
    const first = await runInactivityPass(h.deps, "t3");
    assert.equal(first.warnings.failed, 1);
    const failed = lifecycle(h, a.id)!;
    assert.equal(failed.res, null);
    assert.equal(failed.sent, null);
    assert.equal(failed.due, null);
    assert.ok(failed.deact !== null);
    h.advance(2 * DAY);
    h.state.failEmail = false;
    await runInactivityPass(h.deps, "t3b");
    const ok = lifecycle(h, a.id)!;
    assert.equal(ok.sent, START + 368 * DAY);
    assert.equal(ok.due, START + 382 * DAY);
    assert.equal(warnings(h), 1);
  } finally { await h.close(); }
});

test("two runs at the same time send only one warning", async () => {
  const h = await createHarness();
  try {
    await signUp(h, "a@example.com");
    h.advance(366 * DAY);
    await Promise.all([runInactivityPass(h.deps, "x"), runInactivityPass(h.deps, "y")]);
    assert.equal(warnings(h), 1);
  } finally { await h.close(); }
});

test("a stale reservation is reported and never resent", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h, "a@example.com");
    h.advance(366 * DAY);
    h.state.failEmail = true;
    await runInactivityPass(h.deps, "s1");
    h.state.failEmail = false;
    h.db.prepare("UPDATE users SET inactivity_warning_reserved_at = ? WHERE id = ?").run(START + 366 * DAY - 2 * HOUR, a.id);
    const summary = await runInactivityPass(h.deps, "s2");
    assert.equal(summary.warnings.stale, 1);
    assert.equal(warnings(h), 0);
    assert.notEqual(lifecycle(h, a.id)!.res, null);
  } finally { await h.close(); }
});

test("a successful sign-in within 14 days keeps the account and username", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h, "a@example.com");
    h.advance(366 * DAY);
    await runInactivityPass(h.deps, "k1");
    h.advance(10 * DAY);
    await fullLogin(h, a.username);
    const row = lifecycle(h, a.id)!;
    assert.deepEqual([row.deact, row.res, row.sent, row.due], [null, null, null, null]);
    assert.equal(row.last, START + 376 * DAY);
    h.advance(10 * DAY);
    const summary = await runInactivityPass(h.deps, "k2");
    assert.equal(summary.deleted, 0);
    assert.equal(summary.deactivated, 0);
    assert.equal(warnings(h), 1);
    assert.equal((h.db.prepare("SELECT username FROM users WHERE id = ?").get(a.id) as { username: string }).username, a.username);
  } finally { await h.close(); }
});

test("failed logins, unused codes and unused reset codes do not keep the account; it is deleted after 14 days", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h, "a@example.com");
    h.db.prepare("INSERT INTO oauth_identities (provider, provider_user_id, user_id, email_verified) VALUES ('google', 'g-1', ?, 1)").run(a.id);
    h.advance(366 * DAY);
    await runInactivityPass(h.deps, "d1");
    const warned = lifecycle(h, a.id)!;
    h.advance(3 * DAY);
    assert.equal((await startLogin(h, a.username, "wrong-password-1")).status, 401);
    assert.ok((await startLogin(h, a.username, PASSWORD)).challengeId);
    h.db.prepare("INSERT INTO otp_challenges (id, user_id, purpose, code_hmac, expires_at, max_attempts, created_at, last_sent_at) VALUES ('reset-1', ?, 'reset', 'x', ?, 5, ?, ?)").run(a.id, START, START, START);
    assert.equal(lifecycle(h, a.id)!.last, START);
    assert.equal(lifecycle(h, a.id)!.due, warned.due);

    h.setNow(warned.due! - 1);
    assert.equal((await runInactivityPass(h.deps, "d2")).deleted, 0);
    assert.ok(lifecycle(h, a.id));
    h.setNow(warned.due!);
    assert.equal((await runInactivityPass(h.deps, "d3")).deleted, 1);

    assert.equal(lifecycle(h, a.id), undefined);
    for (const table of ["credentials", "sessions", "otp_challenges", "oauth_identities"]) {
      const n = h.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(a.id) as { n: number };
      assert.equal(n.n, 0, table);
    }
    const me = await h.app.inject({ method: "GET", url: "/auth/me", headers: { cookie: a.cookie } });
    assert.equal(me.statusCode, 401);
    const reuse = await h.app.inject({ method: "POST", url: "/auth/signup", payload: { email: "new@example.com", password: PASSWORD, username: a.username } });
    assert.equal(reuse.statusCode, 201, "username is released");
  } finally { await h.close(); }
});

test("a deactivated user who was never warned is never deleted", async () => {
  const h = await createHarness();
  try {
    const a = await signUp(h, "a@example.com");
    h.advance(366 * DAY);
    h.state.failEmail = true;
    await runInactivityPass(h.deps, "n1");
    h.advance(60 * DAY);
    const summary = await runInactivityPass(h.deps, "n2");
    assert.equal(summary.deleted, 0);
    assert.ok(lifecycle(h, a.id));
  } finally { await h.close(); }
});

test("the email cap limits warnings per run and each deadline follows its own send", async () => {
  const h = await createHarness({ inactivityMaxEmailsPerRun: 1 });
  try {
    insertActiveUser(h, "u1", "u1@example.com", START - 400 * DAY);
    insertActiveUser(h, "u2", "u2@example.com", START - 399 * DAY);
    const first = await runInactivityPass(h.deps, "c1");
    assert.equal(first.deactivated, 2);
    assert.equal(first.warnings.sent, 1);
    h.advance(DAY);
    const second = await runInactivityPass(h.deps, "c2");
    assert.equal(second.warnings.sent, 1);
    assert.equal(lifecycle(h, "u1")!.due, START + 14 * DAY);
    assert.equal(lifecycle(h, "u2")!.due, START + 15 * DAY);
  } finally { await h.close(); }
});

test("the auth plugin runs a catch-up pass on startup, and the job can be turned off", async () => {
  const on = await createHarness();
  try {
    insertActiveUser(on, "old", "old@example.com", START - 400 * DAY);
    await on.app.ready();
    for (let i = 0; i < 50 && lifecycle(on, "old")!.sent === null; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.notEqual(lifecycle(on, "old")!.sent, null);
  } finally { await on.close(); }
  const off = await createHarness({ inactivityJobEnabled: false });
  try {
    insertActiveUser(off, "old", "old@example.com", START - 400 * DAY);
    await off.app.ready();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(lifecycle(off, "old")!.deact, null);
  } finally { await off.close(); }
});

test("schema upgrade adds the lifecycle columns and backfills the last sign-in from sessions", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  initAuthSchema(db);
  db.exec("DROP INDEX idx_users_inactivity; DROP INDEX idx_users_deletion_due");
  for (const column of ["last_successful_signin_at", "deactivated_at", "inactivity_warning_reserved_at", "inactivity_warning_sent_at", "deletion_due_at"]) {
    db.exec(`ALTER TABLE users DROP COLUMN ${column}`);
  }
  db.prepare("INSERT INTO users (id, username, email, status, created_at, updated_at) VALUES ('u', 'u_name', 'u@example.com', 'active', 1000, 1000)").run();
  db.prepare("INSERT INTO sessions (id_hash, user_id, device_id, created_at, last_seen_at) VALUES ('h', 'u', 'd', 5000, 5000)").run();
  initAuthSchema(db);
  initAuthSchema(db);
  const row = db.prepare("SELECT last_successful_signin_at AS last, deactivated_at AS d FROM users WHERE id = 'u'").get() as { last: number; d: number | null };
  assert.equal(row.last, 5000);
  assert.equal(row.d, null);
  db.close();
});
