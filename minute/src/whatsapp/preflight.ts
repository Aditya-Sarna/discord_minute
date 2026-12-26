import "dotenv/config";
import { accessSync, constants, existsSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { loadConfig } from "../config.js";
import { dataDir } from "../limits.js";
import { llmConfigured } from "../llm.js";
import { templatesFrom } from "./delivery.js";
import { endpointId } from "./identity.js";
import { mediaProcessor } from "./media-files.js";
import { cloudApi } from "./transport.js";
import { webhookSettings } from "./webhook.js";

const required = [
  "WHATSAPP_APP_ID", "WHATSAPP_WABA_ID", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET",
  "WHATSAPP_WEBHOOK_VERIFY_TOKEN", "WHATSAPP_LOOKUP_KEY", "WHATSAPP_ENCRYPTION_KEY", "WHATSAPP_OPERATOR",
  "WHATSAPP_PLAYGROUND_ID", "WHATSAPP_REPO_ID", "WHATSAPP_GRAPH_API_VERSION", "WHATSAPP_ACCESS_TOKEN",
];

/** Check local settings without starting workers, creating a database or making a provider request. */
export function checkPilot(env: NodeJS.ProcessEnv, db?: DatabaseSync) {
  const missing = required.filter(name => !env[name]?.trim());
  const problems: string[] = [];
  const check = (name: string, fn: () => unknown) => {
    try {
      if (fn()) return;
    } catch {
      // Even parser errors can contain secrets or private configuration.
    }
    problems.push(name);
  };
  if (!missing.length) {
    check("webhook, identity keys or playground", () => {
      const config = webhookSettings(env);
      if (!config?.playground?.preview.command.trim()) return false;
      check("initialized endpoint", () => db && endpointId(db, config.settings.destination));
      return true;
    });
    check("Cloud API configuration", () => cloudApi(env.WHATSAPP_PHONE_NUMBER_ID ?? "", env.WHATSAPP_GRAPH_API_VERSION ?? "",
      env.WHATSAPP_ACCESS_TOKEN ?? ""));
    check("utility templates", () => templatesFrom(env));
    if (env.WHATSAPP_MEDIA_ENABLED === "true") check("local media service URL", () => mediaProcessor(env));
  }
  if (db) {
    check("database integrity", () => db.prepare("PRAGMA quick_check").get()?.quick_check === "ok" &&
      !db.prepare("PRAGMA foreign_key_check").get());
  }
  return { ok: !missing.length && !problems.length, missing, problems };
}

/** Use the host's own validator when the auth plugin is installed. Loading its
 * config alone avoids initializing routes, transports or a writable database. */
export async function invalidHostAuth(env: NodeJS.ProcessEnv) {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  if (!existsSync(new URL(`../auth/index.${extension}`, import.meta.url))) return false;
  try {
    const { loadAuthConfig } = await import(new URL(`../auth/config.${extension}`, import.meta.url).href);
    loadAuthConfig(env);
    return false;
  } catch {
    return true;
  }
}

/** Inspect PATH without executing a package manager or running project scripts. */
export function missingPreviewNpm(env: NodeJS.ProcessEnv) {
  const projects = loadConfig().playgrounds.filter(p => !env.WHATSAPP_PLAYGROUND_ID || p.id === env.WHATSAPP_PLAYGROUND_ID);
  if (!projects.some(p => p.preview.install || /^\s*npm(?:\.cmd)?(?:\s|$)/i.test(p.preview.command))) return false;
  const names = process.platform === "win32" ? ["npm.cmd", "npm.exe"] : ["npm"];
  return !(env.PATH ?? "").split(delimiter).filter(Boolean).some(dir => names.some(name => {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let db: DatabaseSync | undefined;
  try {
    const file = join(dataDir(), "minute.sqlite");
    const operator = process.env.WHATSAPP_OPERATOR === userInfo().username;
    if (operator && existsSync(file)) db = new DatabaseSync(file, { readOnly: true });
    const pilot = checkPilot(process.env, db);
    const missingHost = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_SIGNING_SECRET", "GITHUB_TOKEN"]
      .filter(key => !process.env[key]?.trim());
    if (!llmConfigured()) missingHost.push("Minute model configuration");
    if (await invalidHostAuth(process.env)) missingHost.push("Minute auth configuration (check AUTH_OTP_SECRET and email settings)");
    if (!existsSync(chromium.executablePath())) missingHost.push("Playwright Chromium");
    if (missingPreviewNpm(process.env)) missingHost.push("npm");
    const ok = operator && pilot.ok && !missingHost.length;
    console.log(JSON.stringify({ ok, operator, databaseOpened: Boolean(db), pilot, missingHost }, null, 2));
    if (!ok) process.exitCode = 1;
  } catch {
    console.error("Unable to inspect the local pilot configuration or database");
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
