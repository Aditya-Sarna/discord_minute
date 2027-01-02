import { log } from "../logger.js";
import { deactivateInactiveUsers } from "./deactivate-flow.js";
import { deleteExpiredInactiveUsers } from "./delete-inactive-flow.js";
import type { AuthDeps } from "./types.js";
import { sendInactivityWarnings, type WarningSummary } from "./warning-flow.js";

const HOUR_MS = 60 * 60 * 1000;

/// @brief Counts describing one complete lifecycle pass.
export type InactivityPassSummary = { deactivated: number; warnings: WarningSummary; deleted: number };

/// @brief Handle for the running lifecycle timer.
export type InactivityJob = {
  runOnce: () => Promise<InactivityPassSummary | undefined>;
  stop: () => Promise<void>;
};

/// @brief Runs deactivation, then the warning emails, then deletions, once.
/// @param deps Injected authentication dependencies.
/// @param jobId Correlation identifier for structured logs.
/// @return Counts for each step.
export async function runInactivityPass(deps: AuthDeps, jobId: string): Promise<InactivityPassSummary> {
  const deactivated = deactivateInactiveUsers(deps, jobId);
  const warnings = await sendInactivityWarnings(deps, jobId);
  const deleted = deleteExpiredInactiveUsers(deps, jobId);
  log.info({ event: "auth.inactive.pass_done", jobId, deactivated, deleted, ...warnings }, "inactivity pass done");
  return { deactivated, warnings, deleted };
}

/// @brief Starts the repeating lifecycle timer. Call runOnce() for the catch-up run at startup.
/// @param deps Injected authentication dependencies.
/// @return Handle to run a pass on demand and to stop the timer.
export function startInactivityJob(deps: AuthDeps): InactivityJob {
  let current: Promise<InactivityPassSummary | undefined> | undefined;
  const runOnce = (): Promise<InactivityPassSummary | undefined> => {
    if (current) return Promise.resolve(undefined);
    const jobId = deps.randomBytes(6).toString("base64url");
    current = runInactivityPass(deps, jobId)
      .catch((err: unknown) => {
        log.error(
          { event: "auth.inactive.pass_failed", jobId, errName: err instanceof Error ? err.name : "UnknownError" },
          "inactivity pass failed",
        );
        return undefined;
      })
      .finally(() => {
        current = undefined;
      });
    return current;
  };
  const timer = setInterval(() => void runOnce(), deps.config.inactivityJobIntervalHours * HOUR_MS);
  timer.unref();
  return {
    runOnce,
    stop: async () => {
      clearInterval(timer);
      await current;
    },
  };
}
