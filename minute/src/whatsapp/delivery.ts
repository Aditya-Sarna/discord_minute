import type { DatabaseSync } from "node:sqlite";
import { isFuture } from "./identity.js";

export const day = 86_400_000;
export const inWindow = (last: number | null, now = Date.now()) =>
  last !== null && last > 0 && !isFuture(last, now) && now - last < day;

const triggers = ["preview", "handoff", "merged", "closed", "changes_requested"] as const;
type Trigger = typeof triggers[number];
export type Template = { name: string; language: { code: string } };
export type Templates = Partial<Record<Trigger, Template>>;

export function templatesFrom(env: NodeJS.ProcessEnv): Templates {
  const templates: Templates = {};
  const code = env.WHATSAPP_TEMPLATE_LANGUAGE ?? "";
  for (const key of triggers) {
    const name = env["WHATSAPP_TEMPLATE_" + key.toUpperCase()]?.trim();
    if (!name) continue;
    if (!/^[a-z0-9_]{1,128}$/.test(name) || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(code)) {
      throw new Error("Invalid WhatsApp template name or language");
    }
    templates[key] = { name, language: { code } };
  }
  return templates;
}

export function notificationFor(templates: Templates | undefined, effect: string) {
  if (!templates) return;
  if (/^proof\/\d+\/desktop$/.test(effect)) return templates.preview;
  if (/^handoff\/\d+$/.test(effect)) return templates.handoff;
  const outcome = effect.match(/^outcome\/\d+\/\d+\/(merged|closed|changes_requested)$/);
  if (outcome) return templates[outcome[1] as Trigger];
}

/** Reserve inside the claim transaction. Unknown sends count against the cap. */
export function reserveNotice(db: DatabaseSync, id: string, contact: string, run: string, now = Date.now()) {
  const quota = db.prepare(`
    SELECT count(*) AS n, max(run_id = ?) AS same_run FROM wa_notifications
    WHERE contact_id = ? AND reserved_ms > ? AND outbox_id <> ?
  `).get(run, contact, now - day, id);
  if (!quota || Number(quota.n) >= 2 || quota.same_run) return false;
  db.prepare(`INSERT INTO wa_notifications(outbox_id, contact_id, run_id, reserved_ms)
    VALUES (?, ?, ?, ?) ON CONFLICT(outbox_id) DO UPDATE SET reserved_ms = excluded.reserved_ms`)
    .run(id, contact, run, now);
  return true;
}

export function retryAfter(response: Response, now = Date.now()) {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  if (!Number.isFinite(ms) || ms < 0) return;
  return Math.min(day, ms);
}
