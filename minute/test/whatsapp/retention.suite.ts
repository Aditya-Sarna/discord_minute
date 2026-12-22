import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { day } from "../../src/whatsapp/delivery.js";
import { queueContent } from "../../src/whatsapp/adapter.js";
import { pruneFiles, pruneRecords } from "../../src/whatsapp/retention.js";
import { usesPilotDatabase } from "../../src/whatsapp/runtime.js";
import { pilotStatus } from "../../src/whatsapp/status.js";
import { workOnce } from "../../src/whatsapp/worker.js";
import { migrateWhatsApp } from "../../src/whatsapp/schema.js";
import { message, sender } from "./fixture.js";
import { pilot, reply, setup } from "./preview-fixture.js";

test("retention only runs against the pilot's main database file", async t => {
  const { db, root } = await setup(t);
  assert.equal(usesPilotDatabase(db, root), false);
  const file = join(root, "minute.sqlite");
  const disk = new DatabaseSync(file);
  try {
    assert.equal(usesPilotDatabase(disk, root), true);
    assert.equal(usesPilotDatabase(disk, join(root, "other")), false);
    db.prepare("ATTACH DATABASE ? AS other").run(file);
    assert.equal(usesPilotDatabase(db, root), false);
    db.exec("DETACH DATABASE other");
  } finally {
    disk.close();
  }
});

test("idle drafts expire locally, then private content, proofs and settled rows are removed in order", async t => {
  const { db, root, runId, makePreview, dispatch, deliver, sent } = await setup(t);
  const preview = makePreview(1);
  await workOnce(db, pilot, async () => preview);
  await dispatch();
  const path = join(root, "proof", preview.key.split("/")[0]);
  const now = Date.now();
  assert.equal(pruneRecords(db, now + 6 * day).expired, 0);
  assert.equal((await pruneFiles(db, root, now + 6 * day)).removed, 0);
  await deliver(reply("resend", "RESEND"));
  await dispatch();
  assert.equal(sent.length, 2);
  assert.equal(pruneRecords(db, now + 8 * day).expired, 1);
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "exited");
  assert.doesNotMatch(String(db.prepare("SELECT data FROM runs").get()?.data), /header|originalAsk|requesterId/);
  assert.equal((await pruneFiles(db, root, now + 14 * day)).removed, 0);
  assert.equal((await pruneFiles(db, root, now + 15 * day)).removed, 1);
  assert.equal(existsSync(path), false);
  assert.equal((await pruneFiles(db, root, now + 15 * day)).removed, 0);
  assert.equal(pruneRecords(db, now + 37 * day).purged, 0);
  assert.equal(pruneRecords(db, now + 39 * day).purged, 1);
  assert.equal(pruneRecords(db, now + 39 * day).purged, 0);
  assert.equal(db.prepare("SELECT 1 FROM runs WHERE id = ?").get(runId), undefined);
  for (const table of ["wa_revisions", "wa_outbox", "wa_payloads", "wa_actions", "jobs", "wa_events"]) {
    assert.equal(db.prepare(`SELECT 1 FROM ${table}`).get(), undefined, table);
  }
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("outstanding identity reviews survive receipt cleanup and remain visible", async t => {
  const { db, deliver } = await setup(t);
  await deliver({ ...message("change", "", 5), type: "system", system: { type: "user_changed_user_id" } });
  pruneRecords(db, Date.now() + 40 * day);
  assert.equal(pilotStatus(db, "ep").holds.identities, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a backup restores suppression, unsettled sends, holds and shared data across repeated maintenance", async t => {
  const { db, root, runId, grantId, deliver, makePreview, dispatch } = await setup(t);
  const preview = makePreview(1);
  await workOnce(db, pilot, async () => preview);
  await dispatch();
  const unknown = queueContent(db, pilot.keys.encryption, { runId, grantId, effectKey: "notice" }, { text: "private" });
  db.prepare("UPDATE wa_outbox SET state = 'unknown' WHERE id = ?").run(unknown);
  await deliver(message("second", "NEW more space", 4), message("stop", "STOP", 5),
    { ...message("unlinked", "STOP", 6), from_user_id: undefined });
  db.exec(`
    INSERT INTO runs VALUES ('legacy','proof','slack','thread',1,NULL,'{"request":"legacy"}','2025-01-01');
    INSERT INTO jobs VALUES ('legacy-job','start','legacy','{"shared":true}','done',1,0,NULL,'2025-01-01');
    INSERT INTO access_overlay VALUES ('discord','admin');
    INSERT INTO webhook_deliveries VALUES ('github','2025-01-01');
  `);
  db.prepare("UPDATE wa_runs SET closed_ms = ? WHERE run_id = ?").run(Date.now(), runId);
  const file = join(root, "backup.sqlite");
  await backup(db, file);
  const copy = new DatabaseSync(file);
  try {
    migrateWhatsApp(copy);
    for (let pass = 0; pass < 2; pass++) {
      const now = Date.now() + 100 * day;
      const changes = pruneRecords(copy, now);
      assert.equal(changes.purged, 0);
      assert.equal((await pruneFiles(copy, root, now)).removed, 0);
    }
    assert.equal(copy.prepare("SELECT consent FROM wa_contacts").get()?.consent, "stopped");
    assert.equal(copy.prepare("SELECT count(*) AS n FROM wa_runs").get()?.n, 2);
    assert.equal(copy.prepare("SELECT state FROM wa_outbox WHERE id = ?").get(unknown)?.state, "unknown");
    assert.equal(copy.prepare("SELECT count(*) AS n FROM wa_audit").get()?.n, 0);
    assert.ok(db.prepare("SELECT 1 FROM wa_audit").get());
    assert.equal(copy.prepare("SELECT data FROM runs WHERE id='legacy'").get()?.data, '{"request":"legacy"}');
    assert.equal(copy.prepare("SELECT payload FROM jobs WHERE id='legacy-job'").get()?.payload, '{"shared":true}');
    assert.equal(copy.prepare("SELECT user_id FROM access_overlay").get()?.user_id, "admin");
    assert.equal(copy.prepare("SELECT id FROM webhook_deliveries").get()?.id, "github");
    const report = pilotStatus(copy, "ep");
    assert.equal(report.holds.stops, 1);
    assert.equal(report.holds.sends, 1);
    assert.equal(report.jobs.due, 1);
    assert.equal(report.previewsLast24h.published, 1);
    assert.equal(report.previewsLast24h.withinRequestWindow, 1);
    assert.equal(pilotStatus(copy, "other").jobs.due, 0);
    assert.doesNotMatch(JSON.stringify(report), new RegExp([sender, runId, grantId, "private", "header"].join("|")));
    assert.equal(copy.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(copy.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    copy.close();
  }
});

test("orphan cleanup stays inside generated directories and skips links, recent captures and other surfaces", async t => {
  const { db, root, makePreview } = await setup(t);
  const other = join(root, "proof", "slack");
  mkdirSync(other, { recursive: true });
  const file = join(other, "keep.txt");
  writeFileSync(file, "keep");
  const link = join(root, "workspaces", "wa-" + randomUUID());
  mkdirSync(join(root, "workspaces"));
  symlinkSync(other, link, process.platform === "win32" ? "junction" : "dir");
  const abandoned = join(root, "workspaces", "wa-" + randomUUID());
  mkdirSync(abandoned);
  makePreview(1);
  const now = Date.now();
  assert.equal((await pruneFiles(db, root, now)).removed, 0);
  assert.deepEqual(await pruneFiles(db, root, now + 2 * day), { removed: 2, skipped: 1 });
  assert.ok(existsSync(link) && existsSync(file));
  assert.equal(existsSync(abandoned), false);
});

test("an unknown approval protects the run until the decision can be reconciled", async t => {
  const { db, runId, makePreview, dispatch, root } = await setup(t);
  await workOnce(db, pilot, async () => makePreview(1));
  await dispatch();
  db.prepare(`INSERT INTO wa_approvals SELECT run_id, revision, start_event_id, ?, 'unknown'
    FROM wa_runs WHERE run_id = ?`).run(Date.now(), runId);
  const later = Date.now() + 100 * day;
  assert.equal(pruneRecords(db, later).expired, 0);
  assert.equal((await pruneFiles(db, root, later)).removed, 0);
  assert.equal(pilotStatus(db, "ep").holds.handoffs, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
