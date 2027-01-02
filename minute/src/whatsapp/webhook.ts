import { createHmac, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { loadConfig } from "../config.js";
import { log } from "../logger.js";
import { registerPilot } from "./runtime.js";
import { inboundConsent, preferenceFor } from "./consent.js";
import { acceptReceipt, startRequest } from "./events.js";
import { explain, routeReply } from "./routing.js";
import { deliveryStatus } from "./outbox.js";
import { recordGithubCallback } from "./outcomes.js";
import { confirmMedia, queueMedia } from "./media.js";
import { audit, endpointId, holdIdentityChange, identityKeys, isFuture, receiptHorizonMs, redeemInvitation, senderTag, type Destination, type IdentityKeys } from "./identity.js";

const route = "/webhooks/whatsapp";
const maxBodyBytes = 3 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

type Settings = {
  media: boolean;
  destination: Destination;
  keys: IdentityKeys;
  playground?: { playgroundId: string; repoId: string };
};

const items = z.array(z.unknown()).optional().catch([]);
const envelope = z.object({ object: z.literal("whatsapp_business_account"), entry: z.array(z.unknown()) });
const entrySchema = z.object({ id: z.string(), changes: z.array(z.unknown()) });
const changeSchema = z.object({
  field: z.literal("messages"),
  value: z.object({
    messaging_product: z.literal("whatsapp"),
    metadata: z.object({ phone_number_id: z.string() }),
    messages: items, statuses: items, contacts: items,
  }),
});
const messageSchema = z.object({
  id: z.string(), timestamp: z.string(), type: z.string(),
  from_user_id: z.string().nullish(),
  system: z.object({ type: z.string() }).optional().catch(undefined),
  group_id: z.unknown(), context: z.unknown(),
  image: z.unknown(), audio: z.unknown(), document: z.unknown(),
  text: z.object({ body: z.string() }).optional(),
  button: z.object({ payload: z.string() }).optional(),
  interactive: z.object({
    type: z.string().optional(),
    button_reply: z.object({ id: z.string() }).optional(),
    list_reply: z.object({ id: z.string() }).optional(),
  }).optional(),
});
type Message = z.infer<typeof messageSchema>;
const identityChanges = new Set(["customer_changed_number", "user_changed_number",
  "customer_identity_changed", "user_changed_user_id"]);
const statusSchema = z.object({
  id: z.string(), timestamp: z.string(), status: z.enum(["sent", "delivered", "read", "failed"]),
  biz_opaque_callback_data: z.string().uuid().optional().catch(undefined),
});

function milliseconds(timestamp: string) {
  return /^\d{1,12}$/.test(timestamp) ? Number(timestamp) * 1000 : 0;
}

function directSender(message: Message, contacts: Set<string>) {
  const id = message.from_user_id;
  if (!id || message.group_id != null || id.endsWith("@g.us")) return undefined;
  // A batch may contain several contacts. Never infer an identity by position.
  if (contacts.size && !contacts.has(id)) return undefined;
  return id;
}

function handleMessage(db: DatabaseSync, settings: Settings, message: Message, contacts: Set<string>, now: number) {
  const { destination, keys, playground } = settings;
  const providerMs = milliseconds(message.timestamp);
  acceptReceipt(db, { ...destination, kind: "inbound", wamid: message.id, providerMs }, receipt => {
    const endpoint = receipt.endpointId;
    const body = message.type === "text" ? message.text?.body?.trim() : undefined;
    const button = message.type === "button" ? message.button?.payload : message.type === "interactive" ?
      message.interactive?.button_reply?.id : undefined;
    const list = message.type === "interactive" ? message.interactive?.list_reply?.id : undefined;
    const attachment = message.type === "image" ? message.image : message.type === "audio" ? message.audio :
      message.type === "document" ? message.document : undefined;
    const caption = z.object({ caption: z.string() }).safeParse(attachment);
    const decision = preferenceFor(body ?? button ?? (caption.success ? caption.data.caption : ""));
    const bsuid = directSender(message, contacts);
    const tag = bsuid && senderTag(endpoint, bsuid, keys.lookup);
    if (message.type === "system" && message.group_id == null && identityChanges.has(message.system?.type ?? "")) {
      return { decision: holdIdentityChange(db, endpoint, receipt.id, tag || undefined, providerMs, now) };
    }
    if (!bsuid || !tag) {
      if (decision === "stopped" && message.group_id == null) {
        audit(db, now, null, "consent", receipt.id, "held", "unresolved_sender");
        return { decision: "stop_review" };
      }
      return { decision: "invalid_sender" };
    }

    const sender = { ...destination, bsuid };
    const validTime = providerMs > 0 && !isFuture(providerMs, now) && now - providerMs < receiptHorizonMs;
    const link = body?.match(/^link\s+(\S+)$/i);
    let binding: string | undefined;
    if (link && validTime && !message.context) {
      binding = redeemInvitation(db, sender, link[1], keys, now);
    }
    if (validTime && (body || button || list || ["image", "document", "audio", "video"].includes(message.type))) {
      db.prepare(`
        UPDATE wa_contacts SET last_user_ms = ? WHERE endpoint_id = ? AND sender_tag = ?
          AND (last_user_ms IS NULL OR last_user_ms < ?)
          AND EXISTS (SELECT 1 FROM wa_bindings b WHERE b.contact_id = wa_contacts.id
            AND b.revoked_ms IS NULL AND b.linked_ms < ?)
      `).run(providerMs, endpoint, tag, providerMs, providerMs);
    }

    if (decision === "stopped" || (decision === "allowed" && body && !message.context)) {
      return { decision: inboundConsent(db, {
        endpoint, tag, eventId: receipt.id, decision, providerMs, now,
      }) };
    }
    if (link) return { decision: binding ? "linked" : "link_denied" };
    if (!validTime || !playground || decision) return { decision: "unsupported" };
    const input = {
      scope: { ...playground, endpointId: endpoint }, sender, lookupKey: keys.lookup,
      providerMs, receiptId: receipt.id, encryption: keys.encryption, text: body ?? "",
    };
    const handle = () => {
      if (message.context != null) {
        const quote = z.object({
          id: z.string(), forwarded: z.literal(false).optional(), frequently_forwarded: z.literal(false).optional(),
        }).safeParse(message.context);
        if (!quote.success) return { decision: "unsupported" };
        const quoted = quote.data.id;
        if (settings.media && attachment) return queueMedia(db, { ...input, quoted }, message.type, attachment, now);
        if (body) return routeReply(db, { ...input, quoted }, now);
        const kind = list ? "list" : "button";
        const id = list ?? button;
        if (message.type !== "interactive" || !id || (list && button) ||
            (message.interactive?.type && message.interactive.type !== kind + "_reply")) return { decision: "unsupported" };
        if (id.startsWith("request.") || (settings.media && kind === "button" && id.startsWith("media."))) {
          return confirmMedia(db, { ...input, quoted }, id, now);
        }
        return routeReply(db, { ...input, quoted, control: { kind, id } }, now);
      }
      if (settings.media && attachment) return queueMedia(db, input, message.type, attachment, now);
      if (!body) return { decision: "unsupported" };
      const request = body.match(/^new\s+([\s\S]+)$/i);
      if (!request) return routeReply(db, input, now);
      return startRequest(db, { ...input, text: request[1] }, now);
    };
    return explain(db, input, message.type, handle(), now);
  }, now);
}

function receive(db: DatabaseSync, settings: Settings, entries: unknown[]) {
  const { destination } = settings;
  const now = Date.now();
  for (const rawEntry of entries) {
    const entry = entrySchema.safeParse(rawEntry);
    if (!entry.success || entry.data.id !== destination.wabaId) continue;
    for (const rawChange of entry.data.changes) {
      const change = changeSchema.safeParse(rawChange);
      if (!change.success) continue;
      const value = change.data.value;
      if (value.metadata.phone_number_id !== destination.phoneNumberId) continue;
      if (!endpointId(db, destination)) throw new Error("WhatsApp endpoint is unavailable");
      const contacts = new Set<string>();
      for (const contact of value.contacts ?? []) {
        if (contact && typeof contact === "object" && "user_id" in contact && typeof contact.user_id === "string") {
          contacts.add(contact.user_id);
        }
      }
      for (const rawMessage of value.messages ?? []) {
        const message = messageSchema.safeParse(rawMessage);
        if (message.success) handleMessage(db, settings, message.data, contacts, now);
      }
      for (const rawStatus of value.statuses ?? []) {
        const parsed = statusSchema.safeParse(rawStatus);
        if (!parsed.success) continue;
        const { id, timestamp, status, biz_opaque_callback_data: callback } = parsed.data;
        const providerMs = milliseconds(timestamp);
        if (!providerMs) continue;
        const reconcile = (endpoint: string) => deliveryStatus(db, endpoint, id, status, callback, now);
        acceptReceipt(db, {
          ...destination, kind: `status:${status}`, wamid: id, providerMs,
        }, receipt => {
          reconcile(receipt.endpointId);
          return { decision: "delivery_status" };
        }, now, callback ? reconcile : undefined);
      }
    }
  }
}

function validSignature(raw: Buffer, header: string | string[] | undefined, secret: string): boolean {
  if (typeof header !== "string" || !/^sha256=[0-9a-fA-F]{64}$/.test(header)) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(header.slice(7), "hex"));
}

export function webhookSettings(env: NodeJS.ProcessEnv) {
  const secret = env.WHATSAPP_APP_SECRET?.trim();
  const verifyToken = env.WHATSAPP_WEBHOOK_VERIFY_TOKEN?.trim();
  const githubSecret = env.WHATSAPP_GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret && !verifyToken) return;
  if (githubSecret && [secret, verifyToken].includes(githubSecret)) throw new Error("Use a separate GitHub callback secret");
  const destination = {
    appId: env.WHATSAPP_APP_ID ?? "", wabaId: env.WHATSAPP_WABA_ID ?? "",
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? "",
  };
  if (!secret || !verifyToken || secret === verifyToken || !Object.values(destination).every(id => /^\d+$/.test(id))) {
    throw new Error("Configure distinct WhatsApp webhook secrets and valid app, WABA and phone number IDs");
  }
  const settings: Settings = { destination, keys: identityKeys(env), media: env.WHATSAPP_MEDIA_ENABLED === "true" };
  const playgroundId = env.WHATSAPP_PLAYGROUND_ID?.trim();
  const repoId = env.WHATSAPP_REPO_ID?.trim();
  // Leaving both blank only records messages and opt-outs. Anything else must name one usable project.
  if (!playgroundId && !repoId) return { settings, secret, verifyToken, githubSecret, playground: undefined };
  if (!playgroundId || !repoId || !/^\d+$/.test(repoId)) {
    throw new Error("Set both WHATSAPP_PLAYGROUND_ID and a numeric WHATSAPP_REPO_ID, or leave both blank");
  }
  const matches = loadConfig().playgrounds.filter(p => p.id === playgroundId);
  if (matches.length !== 1) throw new Error("WHATSAPP_PLAYGROUND_ID must match exactly one playground in minute.config.yaml");
  if (!matches[0].allow.paths.some(path => path.trim())) {
    throw new Error("The WHATSAPP_PLAYGROUND_ID playground needs at least one allowed path");
  }
  settings.playground = { playgroundId, repoId };
  return { settings, secret, verifyToken, githubSecret, playground: matches[0] };
}

export function registerWhatsAppWebhook(app: FastifyInstance, db: DatabaseSync, env = process.env) {
  const configured = webhookSettings(env);
  if (!configured) return;
  const { settings, secret, verifyToken, githubSecret, playground } = configured;
  const { destination, keys } = settings;
  if (playground && settings.playground) {
    registerPilot(app, db, { destination, keys, playground, repoId: settings.playground.repoId }, env);
  } else {
    log.warn("WhatsApp requests are off. Set WHATSAPP_PLAYGROUND_ID and WHATSAPP_REPO_ID to turn them on");
  }

  app.register(async receiver => {
    // Encapsulate the raw parser so GitHub and Discord retain their existing parsers.
    receiver.removeAllContentTypeParsers();
    receiver.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: maxBodyBytes },
      (_request, raw, done) => done(null, raw));

    if (githubSecret && settings.playground) {
      const scope = settings.playground;
      receiver.post<{ Body: Buffer }>(route + "/github", async (request, reply) => {
        if (!Buffer.isBuffer(request.body) || !validSignature(request.body, request.headers["x-hub-signature-256"], githubSecret)) {
          return reply.code(401).send();
        }
        const delivery = request.headers["x-github-delivery"];
        const event = request.headers["x-github-event"];
        if (typeof delivery !== "string" || !/^[\w-]{1,128}$/.test(delivery) || typeof event !== "string") {
          return reply.code(400).send();
        }
        let payload: unknown;
        try {
          payload = JSON.parse(decoder.decode(request.body));
        } catch {
          return reply.code(400).send();
        }
        try {
          const endpoint = endpointId(db, destination);
          if (!endpoint) return reply.code(503).send();
          recordGithubCallback(db, { ...scope, endpointId: endpoint }, delivery, event, payload);
          return { ok: true };
        } catch {
          return reply.code(503).send();
        }
      });
    }

    receiver.get<{ Querystring: Record<string, unknown> }>(route, async (request, reply) => {
      const query = request.query;
      const challenge = query["hub.challenge"];
      if (query["hub.mode"] !== "subscribe" || query["hub.verify_token"] !== verifyToken) {
        return reply.code(403).send();
      }
      if (typeof challenge !== "string" || !challenge) return reply.code(400).send();
      return reply.type("text/plain").send(challenge);
    });

    receiver.post<{ Body: Buffer }>(route, async (request, reply) => {
      if (!Buffer.isBuffer(request.body) || !validSignature(request.body, request.headers["x-hub-signature-256"], secret)) {
        return reply.code(401).send();
      }
      let payload: unknown;
      try {
        payload = JSON.parse(decoder.decode(request.body));
      } catch {
        return reply.code(400).send();
      }
      const parsed = envelope.safeParse(payload);
      if (!parsed.success) return reply.code(400).send();
      try {
        receive(db, settings, parsed.data.entry);
      } catch {
        // Retrying the batch is safe. Previously committed receipts are deduplicated.
        return reply.code(503).send({ ok: false });
      }
      return { ok: true };
    });
  });
}
