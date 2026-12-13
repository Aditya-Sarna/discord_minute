import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const testDir = join(process.cwd(), "test");
const files = readdirSync(testDir)
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => join("test", name));

if (files.length === 0) {
  console.error("No test files found in test/.");
  process.exit(1);
}

const env = { ...process.env };
delete env.PLAYWRIGHT_BROWSERS_PATH;

const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], {
  stdio: "inherit",
  env,
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 1);
