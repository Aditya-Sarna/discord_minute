import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { killAllPreviews } from "../../src/preview.js";
import { capturePrivatePreview } from "../../src/whatsapp/preview.js";
import { handoffOnce } from "../../src/whatsapp/handoff.js";
import { checkOutcome } from "../../src/whatsapp/outcomes.js";
import { proofKey } from "../../src/whatsapp/proof.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { message, sender } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

test("signed WhatsApp request through real desktop and phone captures to a single reviewed outcome",
  { timeout: 60_000 }, async t => {
    if (!existsSync(chromium.executablePath()) && !process.env.CI) return t.skip("Playwright Chromium is not installed");
    const { db, root, runId, deliver, dispatch, sent, uploads } = await setup(t);
    const workspaceDir = join(root, "fixture");
    cpSync(fileURLToPath(new URL("../fixtures/mini-preview", import.meta.url)), workspaceDir, { recursive: true });
    t.after(killAllPreviews);
    const playground = {
      ...pilot.playground,
      preview: { ...pilot.playground.preview, baseUrl: "", command: "node server.js", install: false,
        cwd: "", url: "http://127.0.0.1:3000", waitSeconds: 15, defaultRoute: "/" },
    };
    const directory = "wa-" + randomUUID();
    const server = join(workspaceDir, "server.js");
    const sentinel = "MINUTE_TEST_PRIVATE";
    const old = process.env[sentinel];
    process.env[sentinel] = "private-test-only";
    t.after(() => {
      if (old === undefined) delete process.env[sentinel];
      else process.env[sentinel] = old;
    });
    writeFileSync(server, `if (process.env.${sentinel} || process.env.GITHUB_TOKEN || process.env.WHATSAPP_APP_SECRET) process.exit(2);\n`
      + readFileSync(server, "utf8"));
    assert.throws(() => capturePrivatePreview(directory, {
      ...playground, preview: { ...playground.preview, cwd: ".." },
    }, workspaceDir, "/"), /outside WhatsApp workspace/);
    const capture = await capturePrivatePreview(directory, playground, workspaceDir, "/");
    assert.ok(capture.path && capture.phonePath, capture.skippedReason);
    const sha = "a".repeat(40);
    const candidate = {
      number: 42, sha, key: proofKey(directory), url: "https://example.test/pull/42",
      proof: { caption: "Updated the header", route: "/", filesChanged: ["index.html"] },
    };
    await workOnce(db, pilot, async ({ checkpoint }) => { checkpoint(candidate); return candidate; });
    await dispatch();
    await deliver(reply("phone", "MOBILE"), reply("phone", "MOBILE"));
    await dispatch();
    const widths = await Promise.all(uploads.map(async form =>
      Buffer.from(await (form.get("file") as Blob).arrayBuffer()).readUInt32BE(16)));
    assert.deepEqual(widths, [1280, 390]);
    await deliver(reply("approve", "APPROVE", 2));
    await dispatch();
    const button = sent[2].interactive!.action.buttons[0].reply;
    const confirmation = {
      ...reply("accept", "", 3), type: "interactive",
      interactive: { type: "button_reply", button_reply: button },
    };
    await deliver(confirmation, confirmation);
    const head = { node: "local", open: true, draft: true, number: 42, sha, branch: runId,
      base: pilot.playground.github.defaultBranch, repoId: "4", baseRepoId: "4" };
    const comments: string[] = [];
    await handoffOnce(db, pilot, async () => ({
      head: async () => ({ ...head }),
      comment: async (commit, body) => { assert.equal(commit, sha); comments.push(body); },
      hasReview: async (commit, body) => commit === sha && comments.includes(body),
      markReady: async () => { head.draft = false; },
    }));
    assert.equal(comments.length, 1);
    assert.equal(head.draft, false);
    await dispatch();
    await checkOutcome(db, pilot, async () => "merged");
    await checkOutcome(db, pilot, async () => "closed");
    await dispatch();
    await dispatch();
    assert.equal(sent.length, 5);
    assert.ok(sent.every(item => item.recipient === sender));
    assert.match(sent[4].text!.body, /#42 .*Preview 1.*merged/s);
    await deliver(message("optout", "STOP", 10), message("again", "NEW change the header", 11));
    assert.equal(db.prepare("SELECT count(*) AS n FROM wa_runs").get()?.n, 1);
    assert.equal(db.prepare("SELECT 1 FROM wa_payloads").get(), undefined);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
