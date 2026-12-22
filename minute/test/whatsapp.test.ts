// Test runners that only read this directory still need to cover the WhatsApp suites.
import { readdirSync } from "node:fs";

for (const name of readdirSync(new URL("./whatsapp/", import.meta.url)).sort()) {
  if (name.endsWith(".test.ts")) await import(new URL(`./whatsapp/${name}`, import.meta.url).href);
}
