import { randomBytes, randomInt } from "node:crypto";
import cookie from "@fastify/cookie";
import type { FastifyInstance } from "fastify";
import { getDb } from "../db.js";
import { HibpBreachChecker, InMemoryBreachChecker } from "./breach-check.js";
import { loadAuthConfig, type AuthConfig } from "./config.js";
import { BrevoEmailSender } from "./email/brevo.js";
import { ConsoleEmailSender } from "./email/console.js";
import { InMemoryEmailSender } from "./email/memory.js";
import type { EmailSender } from "./email/types.js";
import { startInactivityJob, type InactivityJob } from "./inactivity-job.js";
import { registerAuthRoutes } from "./routes.js";
import type { AuthDeps } from "./types.js";

/// @brief Optional dependency overrides accepted by authPlugin for testing or custom wiring.
export type AuthPluginOptions = Partial<AuthDeps> & {
  config?: AuthConfig;
};

function defaultEmailSender(config: AuthConfig): EmailSender {
  if (config.emailMode === "brevo") {
    return new BrevoEmailSender({
      apiKey: config.brevoApiKey,
      senderEmail: config.emailFrom,
      senderName: config.emailFromName,
    });
  }
  if (config.emailMode === "memory") {
    return new InMemoryEmailSender();
  }
  return new ConsoleEmailSender(config.nodeEnv);
}

/// @brief Fastify plugin registering cookie parsing and all Minute authentication routes.
/// @param app Fastify instance.
/// @param opts Optional dependency overrides (clock, randomness, db, email, breach checker).
export async function authPlugin(
  app: FastifyInstance,
  opts: AuthPluginOptions = {},
): Promise<void> {
  const config = opts.config ?? loadAuthConfig();
  const deps: AuthDeps = {
    db: opts.db ?? getDb(),
    config,
    emailSender: opts.emailSender ?? defaultEmailSender(config),
    breachChecker:
      opts.breachChecker ??
      (config.hibpEnabled ? new HibpBreachChecker() : new InMemoryBreachChecker()),
    now: opts.now ?? (() => Date.now()),
    randomInt: opts.randomInt ?? ((max: number) => randomInt(0, max)),
    randomBytes: opts.randomBytes ?? randomBytes,
  };

  await app.register(cookie);
  registerAuthRoutes(app, deps);

  if (config.inactivityJobEnabled) {
    let job: InactivityJob | undefined;
    app.addHook("onReady", async () => {
      job = startInactivityJob(deps);
      void job.runOnce();
    });
    app.addHook("onClose", async () => {
      await job?.stop();
    });
  }
}
