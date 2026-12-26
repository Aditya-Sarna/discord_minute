import { log } from "../logger.js";
import { INACTIVITY_YEARS, subtractYears } from "./inactivity-rules.js";
import { deactivateUser, listInactiveUserIds } from "./inactivity-store.js";
import type { AuthDeps } from "./types.js";

/// @brief Deactivates active accounts with no successful sign-in for a year and ends their sessions.
///
/// Username, password hash and linked Google or GitHub identities are kept. Pending
/// (unverified) accounts are never touched.
/// @param deps Injected authentication dependencies.
/// @param jobId Correlation identifier for structured logs.
/// @return Number of accounts deactivated in this run.
export function deactivateInactiveUsers(deps: AuthDeps, jobId: string): number {
  const now = deps.now();
  const cutoff = subtractYears(now, INACTIVITY_YEARS);
  let deactivated = 0;
  for (const userId of listInactiveUserIds(deps.db, cutoff)) {
    if (!deactivateUser(deps.db, userId, now, cutoff)) continue;
    deactivated += 1;
    log.info({ event: "auth.inactive.deactivated", jobId, userId }, "inactive account deactivated");
  }
  return deactivated;
}
