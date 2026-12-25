// Runs the WhatsApp suites. They are not named *.test.ts because the shell would then expand
// the unquoted pattern in `npm test` to that folder alone and skip every other test.
import { readdirSync } from "node:fs";

for (const name of readdirSync(new URL("./whatsapp/", import.meta.url)).sort()) {
  if (name.endsWith(".suite.ts")) await import(new URL(`./whatsapp/${name}`, import.meta.url).href);
}
