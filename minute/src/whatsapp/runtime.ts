import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { log } from "../logger.js";
import type { Pilot } from "./access.js";
import { templatesFrom } from "./delivery.js";
import { handoffOnce, recoverHandoffs } from "./handoff.js";
import { checkOutcome } from "./outcomes.js";
import { cloudApi, dispatchOne } from "./transport.js";
import { endpointId } from "./identity.js";
import { answerOnce, recoverPreviewJobs, workOnce } from "./worker.js";

/** Grants keep the repository ID that GitHub confirmed. If none match, every requester would be ignored. */
export function grantsMismatch(db: DatabaseSync, pilot: Pilot) {
  const grants = db.prepare(`
    SELECT count(*) AS total, count(*) FILTER (WHERE g.playground_id = ? AND g.repo_id = ?) AS usable
    FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id
    WHERE b.endpoint_id = ? AND g.revoked_ms IS NULL AND b.revoked_ms IS NULL
  `).get(pilot.playground.id, pilot.repoId, endpointId(db, pilot.destination) ?? "");
  return Number(grants?.total) > 0 && !grants?.usable;
}

// A handoff or send for one run need not wait for another run's screenshot.
export function registerPilot(app: FastifyInstance, db: DatabaseSync, pilot: Pilot, env: NodeJS.ProcessEnv) {
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  app.addHook("onReady", async () => {
    if (grantsMismatch(db, pilot)) {
      log.error("No WhatsApp requester has access to the configured project. Check WHATSAPP_PLAYGROUND_ID and WHATSAPP_REPO_ID, or grant access again");
    }
  });
  if (!token) return;
  const delivery = { ...pilot, templates: templatesFrom(env) };
  const graph = cloudApi(pilot.destination.phoneNumberId, env.WHATSAPP_GRAPH_API_VERSION ?? "", token);
  let stopping = false;
  const tasks = new Set<Promise<void>>();
  const timers: NodeJS.Timeout[] = [];
  function poll(name: string, task: () => Promise<void>, interval = 500) {
    let busy = false;
    timers.push(setInterval(() => {
      if (busy || stopping) return;
      busy = true;
      const current = task().catch(() => {
        log.error({ worker: name }, "WhatsApp worker failed");
      }).finally(() => {
        tasks.delete(current);
        busy = false;
      });
      tasks.add(current);
    }, interval));
  }
  app.addHook("onReady", async () => {
    recoverPreviewJobs(db, pilot.keys.encryption);
    recoverHandoffs(db);
    const expire = db.prepare("DELETE FROM wa_selections WHERE expires_ms <= ?");
    expire.run(Date.now());
    poll("expiry", async () => { expire.run(Date.now()); }, 60_000);
    poll("questions", () => answerOnce(db, pilot));
    poll("preview", () => workOnce(db, pilot));
    poll("handoff", () => handoffOnce(db, pilot));
    poll("outcomes", () => checkOutcome(db, pilot), 2_000);
    poll("delivery", () => dispatchOne(db, delivery, graph));
  });
  app.addHook("onClose", async () => {
    stopping = true;
    timers.forEach(timer => clearInterval(timer));
    await Promise.all(tasks);
  });
}
