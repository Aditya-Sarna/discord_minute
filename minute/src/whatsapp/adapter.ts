import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { splitAnswer } from "../ask.js";
import type { ChatAdapter } from "../surfaces/types.js";
import { seal } from "./identity.js";
import { queueMessage } from "./outbox.js";

export type View = "desktop" | "mobile";
export type Choice = { id: string; title: string; description: string };
export type Controls = { button: { id: string; title: string } } | { rows: Choice[] };
export type Content = { text: string; view?: View; controls?: Controls };
type Target = { runId: string; grantId: string; revision?: number; effectKey: string };
type Selection = { grantId: string; effectKey: `select/${string}`; runId?: never; revision?: never };

function clip(value: string, limit: number) {
  const text = value.replace(/\0/g, "").trim();
  if (!text) throw new Error("Empty WhatsApp message");
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function previewContent(revision: number, view: View, summary: string, prNumber?: number): Content {
  const title = `Preview ${revision} · ${view}${prNumber ? ` · #${prNumber}` : ""}`;
  const instructions = "Reply to this image with an edit, MOBILE, RESEND, or APPROVE to confirm this version for engineering review.";
  return { view, text: `${title}\n${clip(summary || "Change ready", 800)}\n\n${instructions}` };
}

/** The intent and its encrypted contents share the caller's transaction. */
export function queueContent(db: DatabaseSync, key: Buffer, target: Target | Selection, content: Content): string {
  // A savepoint is atomic on its own and nests inside a webhook or worker
  // transaction, including on Node versions without DatabaseSync.isTransaction.
  db.exec("SAVEPOINT wa_message");
  try {
    const payloadRef = randomUUID();
    const id = queueMessage(db, { ...target, payloadRef, dueMs: Date.now() });
    const encrypted = seal(["message", id, target.runId ?? target.grantId], JSON.stringify(content), key);
    // Repeated effects retain the original payload, even after settlement.
    db.prepare(`
      INSERT INTO wa_payloads (id, outbox_id, encrypted)
      SELECT payload_ref, id, ? FROM wa_outbox WHERE id = ? AND payload_ref = ? AND state = 'pending'
    `).run(encrypted, id, payloadRef);
    db.exec("RELEASE wa_message");
    return id;
  } catch (error) {
    db.exec("ROLLBACK TO wa_message; RELEASE wa_message");
    throw error;
  }
}

/** Bind to one durable workflow step. IDs are local outbox IDs until Meta accepts the send. */
export function whatsappAdapter(db: DatabaseSync, key: Buffer, target: Target): ChatAdapter {
  const send = (kind: string, content: Content) =>
    queueContent(db, key, { ...target, effectKey: `${kind}/${target.effectKey}` }, content);
  const text = (kind: string, body: string) => {
    send(kind, { text: clip(body, 4096) });
    return Promise.resolve();
  };
  return {
    mention: () => "you",
    postOrUpdateStatus: (body, id) => Promise.resolve(id ?? send("status", { text: clip(body, 4096) })),
    postRefuse: reason => text("refuse", reason),
    postAnswer: async (body, options) => {
      const full = [options?.title, body, options?.footer].filter(Boolean).join("\n\n");
      // Answers use Markdown bold. WhatsApp uses single asterisks. Leave quoted code as it is.
      const formatted = full.split(/(```[\s\S]*?```|`[^`\n]*`)/)
        .map((part, index) => index % 2 ? part : part.replace(/\*\*(.+?)\*\*/g, "*$1*")).join("");
      splitAnswer(formatted).forEach((part, index) => {
        queueContent(db, key, { ...target, effectKey: `answer/${target.effectKey}${index ? "/" + (index + 1) : ""}` },
          { text: clip(part, 4096) });
      });
    },
    postProof: (proof, run) => {
      if (!target.revision || run.id !== target.runId || run.surface !== "whatsapp" || proof.skippedReason) {
        throw new Error("WhatsApp preview must identify a published revision");
      }
      return Promise.resolve(send("proof", previewContent(target.revision, "desktop", proof.caption, run.prNumber)));
    },
    postHandoff: run => {
      if (run.id !== target.runId || run.status !== "handed_off") throw new Error("Handoff is incomplete");
      return text("handoff", `Preview ${target.revision} for #${run.prNumber} is ready for engineering review. Engineering decides whether to merge.`);
    },
    postExit: reason => text("exit", reason),
    stampSignedOff: (_id, line) => text("signed", line),
    askWithChips: (question, chips) => text("question",
      [question, ...chips.map((chip, i) => `${i + 1}. ${chip.label}`)].join("\n")),
    // Server-side controls expire in SQLite. Sent messages cannot lock the chat.
    disableProofButtons: async () => {},
    lockThread: async () => {},
    setTyping: async () => {},
  };
}
