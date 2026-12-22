import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { simpleGit } from "simple-git";
import { LIMITS } from "../../src/limits.js";
import { NothingToUndo, undoLastEdit } from "../../src/whatsapp/preview.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { pilot, reply, setup } from "./preview-fixture.js";

const editMessage = "minute: update playground preview";

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "minute-undo-"));
  // Git marks its objects read-only. The synchronous remove cannot delete those on Windows.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

async function open(root: string) {
  const git = simpleGit(root);
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.test"], ["core.autocrlf", "false"]]) {
    await git.addConfig(key, value);
  }
  const file = join(root, "page.css");
  return {
    git, value: () => readFileSync(file, "utf8").trim(),
    edit: async (value: string) => {
      writeFileSync(file, value + "\n");
      await git.add("page.css");
      await git.commit(editMessage);
    },
    undo: async (revisions: number) => {
      await undoLastEdit(git, revisions);
      await git.commit("minute: revert previous preview");
    },
  };
}

test("repeated undo steps back through edits and never reaches merged Minute work", async t => {
  const root = folder(t);
  await simpleGit(root).init();
  const page = await open(root);
  await page.edit("before");
  await page.edit("merged earlier"); // Main can already contain a Minute commit with the same message.
  await page.git.checkoutLocalBranch("minute-test");
  await page.edit("red");
  await page.edit("blue");
  await page.undo(2);
  assert.equal(page.value(), "red");
  await page.edit("green");
  await page.undo(4);
  assert.equal(page.value(), "red");
  await page.undo(5);
  assert.equal(page.value(), "merged earlier");
  await assert.rejects(undoLastEdit(page.git, 6), NothingToUndo);
  assert.equal(page.value(), "merged earlier");
  assert.equal((await page.git.status()).files.length, 0);
});

test("a fresh shallow checkout holds enough history to undo every allowed edit", async t => {
  const root = folder(t);
  await simpleGit(root).init();
  const origin = await open(root);
  await origin.edit("base");
  const edits = LIMITS.iterations / 2;
  for (let i = 1; i <= edits; i++) await origin.edit("edit " + i);
  const copy = folder(t);
  await simpleGit().clone(pathToFileURL(root).href, copy,
    ["--config", "core.autocrlf=false", "--depth", String(LIMITS.iterations + 1)]);
  const page = await open(copy);
  for (let i = edits; i > 0; i--) {
    await page.undo(2 * edits - i);
    assert.equal(page.value(), i > 1 ? "edit " + (i - 1) : "base");
  }
});

test("an undo with nothing left explains itself and keeps the current preview", async t => {
  const { db, deliver, dispatch, sent, makePreview } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatch();
  await deliver(reply("undo", "UNDO"));
  await workOnce(db, pilot, async () => { throw new NothingToUndo(); });
  await dispatch();
  assert.match(sent[1].text!.body, /nothing left to undo.*Reply to preview 1/i);
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "proof");
});
