import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { log } from "../logger.js";
import type { Pilot } from "./access.js";
import { templatesFrom } from "./delivery.js";
import { handoffOnce, recoverHandoffs } from "./handoff.js";
import { checkOutcome } from "./outcomes.js";
import { expireMedia, processMedia } from "./media.js";
import { mediaProcessor } from "./media-files.js";
import { cloudApi, dispatchOne } from "./transport.js";
import { recoverPreviewJobs, workOnce } from "./worker.js";

// A handoff or send for one run need not wait for another run's screenshot.
export function registerPilot(app: FastifyInstance, db: DatabaseSync, pilot: Pilot, env: NodeJS.ProcessEnv) {
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  if (!token) return;
  const delivery = { ...pilot, templates: templatesFrom(env) };
  const graph = cloudApi(pilot.destination.phoneNumberId, env.WHATSAPP_GRAPH_API_VERSION ?? "", token);
  const extract = env.WHATSAPP_MEDIA_ENABLED === "true" ? mediaProcessor(env) : undefined;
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
    recoverPreviewJobs(db);
    recoverHandoffs(db);
    expireMedia(db, true);
    if (extract) poll("media", () => processMedia(db, pilot, extract));
    const expire = db.prepare("DELETE FROM wa_selections WHERE expires_ms <= ?");
    expire.run(Date.now());
    poll("expiry", async () => { expire.run(Date.now()); expireMedia(db); }, 60_000);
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
