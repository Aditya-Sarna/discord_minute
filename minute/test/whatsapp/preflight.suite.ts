import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPilot, invalidHostAuth, missingPreviewNpm } from "../../src/whatsapp/preflight.js";
import { config, fixture } from "./fixture.js";

const env = {
  ...config, WHATSAPP_ACCESS_TOKEN: "simulated-token", WHATSAPP_GRAPH_API_VERSION: "v25.0",
  WHATSAPP_OPERATOR: "operator",
};

test("offline pilot checks verify the endpoint and do not run workers, write data or use the network", t => {
  const { db } = fixture(t);
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network access"); });
  const changes = () => db.prepare("SELECT total_changes() AS n").get()?.n;
  const before = changes();
  assert.deepEqual(checkPilot(env, db), { ok: true, missing: [], problems: [] });
  assert.equal(checkPilot({ ...env, WHATSAPP_PHONE_NUMBER_ID: "777" }, db).ok, false);
  assert.equal(checkPilot(env).ok, false);
  assert.equal(changes(), before);
  assert.equal(http.mock.callCount(), 0);
});

test("preflight validates optional host auth settings without starting the plugin", async t => {
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network access"); });
  const installed = existsSync(new URL("../../src/auth/index.ts", import.meta.url));
  assert.equal(await invalidHostAuth({ NODE_ENV: "production", AUTH_OTP_SECRET: "short" }), installed);
  assert.equal(await invalidHostAuth({ NODE_ENV: "test", AUTH_EMAIL_MODE: "memory" }), false);
  assert.equal(http.mock.callCount(), 0);
});

test("preflight detects npm on PATH without executing it", t => {
  const root = mkdtempSync(join(tmpdir(), "minute-wa-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = { ...env, PATH: root };
  assert.equal(missingPreviewNpm(settings), true);
  writeFileSync(join(root, process.platform === "win32" ? "npm.cmd" : "npm"), "", { mode: 0o755 });
  assert.equal(missingPreviewNpm(settings), false);
});

test("preflight names missing settings and redacts secrets from invalid configuration", t => {
  const { db } = fixture(t);
  assert.ok(checkPilot({}, db).missing.includes("WHATSAPP_ACCESS_TOKEN"));
  const result = checkPilot({ ...env, WHATSAPP_APP_SECRET: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
    WHATSAPP_TEMPLATE_PREVIEW: "bad template", WHATSAPP_MEDIA_ENABLED: "true",
    WHATSAPP_MEDIA_BASE_URL: "https://secret.invalid/private" }, db);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ["webhook, identity keys or playground", "utility templates", "local media service URL"]);
  assert.doesNotMatch(JSON.stringify(result), /simulated-token|test-verify|secret.invalid|bad template/);
});
