import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { loadConfig } from "../../src/config.js";
import { identityKeys } from "../../src/whatsapp/identity.js";
import { proofKey } from "../../src/whatsapp/proof.js";
import { cloudApi, dispatchOne } from "../../src/whatsapp/transport.js";
import { change, config, fixture, message, time } from "./fixture.js";

export const pilot = {
  destination: { appId: "1", wabaId: "2", phoneNumberId: "3" },
  keys: identityKeys(config), playground: loadConfig().playgrounds[0], repoId: "4",
};
export const reply = (id: string, text: string, n = 1) =>
  ({ ...message(id, text, 8), context: { id: "wamid.out" + n } });

export async function setup(t: TestContext, options: NodeJS.ProcessEnv = {}) {
  const { app, db, deliver, enroll, post } = fixture(t, options);
  const { grantId } = await enroll();
  await deliver(message("yes", "START", 2), message("request", "NEW paint the header blue", 3));
  const runId = String(db.prepare("SELECT run_id FROM wa_runs").get()?.run_id);
  const old = process.env.MINUTE_DATA_DIR;
  const root = mkdtempSync(join(tmpdir(), "minute-wa-"));
  process.env.MINUTE_DATA_DIR = root;
  t.after(() => {
    if (old === undefined) delete process.env.MINUTE_DATA_DIR;
    else process.env.MINUTE_DATA_DIR = old;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function makePreview(n: number) {
    const dir = "wa-" + randomUUID();
    const path = join(root, "proof", dir);
    mkdirSync(path, { recursive: true });
    for (const name of ["after.png", "after-phone.png"]) {
      writeFileSync(join(path, name), Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(name + n)]));
    }
    return {
      sha: String(n).repeat(40), key: proofKey(dir), number: 10, url: "https://example.com/pr/10",
      proof: { caption: "Blue header " + n, route: "/", filesChanged: ["app.css"] },
    };
  }
  const sent: Array<{
    recipient: string; to?: string; image?: { id: string; caption: string }; text?: { body: string };
    interactive?: {
      type: string; body: { text: string };
      action: {
        buttons: { reply: { id: string; title: string } }[];
        sections: { rows: { id: string; title: string; description: string }[] }[];
      };
    };
  }> = [];
  const uploads: FormData[] = [];
  const graph = cloudApi("3", "v25.0", "test-token", async (url, init) => {
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-token");
    if (String(url).endsWith("/media")) {
      uploads.push(init?.body as FormData);
      return Response.json({ id: "123" });
    }
    assert.equal(url, "https://graph.facebook.com/v25.0/3/messages");
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ messages: [{ id: "wamid.out" + sent.length }] });
  });
  const dispatch = () => dispatchOne(db, pilot, graph);
  async function receipt(n: number, status: string, callback?: string) {
    const statuses = [{
      id: "wamid.out" + n, status, timestamp: String(time + 25), biz_opaque_callback_data: callback,
    }];
    const result = await post(JSON.stringify({
      object: "whatsapp_business_account", entry: [{ id: "2", changes: [change([], { statuses })] }],
    }));
    assert.equal(result.statusCode, 200, result.body);
  }
  return { app, db, deliver, grantId, runId, makePreview, sent, uploads, graph, dispatch, root, post, receipt };
}
