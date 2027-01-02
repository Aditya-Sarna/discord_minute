import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { dataDir } from "../limits.js";
import type { View } from "./adapter.js";

function png(key: string, view: View) {
  if (!/^wa-[a-f0-9-]{36}$/.test(key)) throw new Error("Invalid preview key");
  const root = realpathSync(dataDir());
  const file = resolve(root, "proof", key, view === "desktop" ? "after.png" : "after-phone.png");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 5_000_000 || realpathSync(file) !== file) {
    throw new Error("Unavailable preview");
  }
  const bytes = readFileSync(file);
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("Invalid preview");
  return bytes;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Bind the private captures to this immutable revision, including across resends.
export function proofKey(directory: string) {
  return [directory, digest(png(directory, "desktop")), digest(png(directory, "mobile"))].join("/");
}

export function readProof(key: string, view: View) {
  const [directory, desktop, mobile] = key.split("/");
  const bytes = png(directory, view);
  if (digest(bytes) !== (view === "desktop" ? desktop : mobile)) throw new Error("Preview changed");
  return bytes;
}
