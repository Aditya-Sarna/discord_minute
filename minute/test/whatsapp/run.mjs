import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, [
  "--import", "tsx", "--test", "--test-concurrency=2", "test/whatsapp/*.suite.ts",
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
