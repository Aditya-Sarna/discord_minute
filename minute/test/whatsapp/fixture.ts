import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { TestContext } from "node:test";
import Fastify from "fastify";
import { closeDb, openDb } from "../../src/db.js";
import { loadConfig } from "../../src/config.js";
import { registerGithubWebhook } from "../../src/webhooks.js";
import { grantRequester, issueInvitation } from "../../src/whatsapp/identity.js";
import { registerWhatsAppWebhook } from "../../src/whatsapp/webhook.js";

export const config = {
  WHATSAPP_APP_SECRET: "test-app-secret",
  WHATSAPP_GITHUB_WEBHOOK_SECRET: "test-github-secret",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "test-verify",
  WHATSAPP_APP_ID: "1",
  WHATSAPP_WABA_ID: "2",
  WHATSAPP_PHONE_NUMBER_ID: "3",
  WHATSAPP_LOOKUP_KEY: "ab".repeat(32),
  WHATSAPP_ENCRYPTION_KEY: "cd".repeat(32),
  WHATSAPP_PLAYGROUND_ID: loadConfig().playgrounds[0].id,
  WHATSAPP_REPO_ID: "4",
};
export const scope = { endpointId: "ep", playgroundId: config.WHATSAPP_PLAYGROUND_ID, repoId: "4" };
export const path = "/webhooks/whatsapp";
export const time = Math.floor(Date.now() / 1000) - 120;
export const sender = "US.000123";
export function message(id: string, body: string, offset = 0, from = sender) {
  return {
    id: "wamid." + id, type: "text", timestamp: String(time + offset),
    from_user_id: from, text: { body },
  };
}

export function change(messages: unknown[], other = {}) {
  return {
    field: "messages",
    value: { messaging_product: "whatsapp", metadata: { phone_number_id: "3" }, messages, ...other },
  };
}

export function payload(...messages: unknown[]) {
  return { object: "whatsapp_business_account", entry: [{ id: "2", changes: [change(messages)] }] };
}

export function signature(body: string | Buffer) {
  return "sha256=" + createHmac("sha256", config.WHATSAPP_APP_SECRET).update(body).digest("hex");
}

export function fixture(t: TestContext, options: NodeJS.ProcessEnv = {}) {
  const db = openDb(":memory:");
  db.exec("INSERT INTO wa_endpoints VALUES ('ep', '1', '2', '3', NULL)");
  const app = Fastify();
  registerGithubWebhook(app);
  registerWhatsAppWebhook(app, db, { ...config, ...options });
  t.after(async () => {
    await app.close();
    closeDb();
  });
  const post = (raw: string | Buffer, sig = signature(raw)) => app.inject({
    method: "POST", url: path, payload: raw,
    headers: { "content-type": "application/json; charset=utf-8", "x-hub-signature-256": sig },
  });
  async function deliver(...messages: unknown[]) {
    const response = await post(JSON.stringify(payload(...messages)));
    assert.equal(response.statusCode, 200, response.body);
  }
  async function enroll() {
    t.mock.timers.enable({ apis: ["Date"], now: time * 1000 });
    const invite = issueInvitation(db, "ep", "directory/test", "admin", (time - 1) * 1000);
    await deliver(message("link", "LINK " + invite.token));
    t.mock.timers.reset();
    const binding = db.prepare("SELECT id FROM wa_bindings").get()?.id;
    assert.ok(typeof binding === "string");
    const grantId = grantRequester(db, scope, binding, "admin", (time + 1) * 1000);
    return { grantId, binding };
  }
  return { db, app, post, deliver, enroll };
}
