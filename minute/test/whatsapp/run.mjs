import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A top-level-only test runner misses the WhatsApp directory. Avoid a second
// run when the host already includes nested test files in its test command.
if (process.argv.includes("--if-needed")) {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  if (pkg.scripts.test.includes("test/**/*.test.ts")) process.exit(0);
}

const local = fileURLToPath(new URL("../../node_modules/.playwright", import.meta.url));
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync(local)) process.env.PLAYWRIGHT_BROWSERS_PATH = local;
const result = spawnSync(process.execPath, [
  "--import", "tsx", "--test", "--test-concurrency=2", "test/whatsapp/*.test.ts",
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
