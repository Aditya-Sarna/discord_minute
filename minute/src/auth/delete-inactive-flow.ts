import { log } from "../logger.js";
import { removeInactiveAccountIfDue } from "./account-removal.js";
import { listDeletionDueIds } from "./inactivity-store.js";
import type { AuthDeps } from "./types.js";

/// @brief Permanently deletes warned accounts that did not sign in within the 14 days.
///
/// Uses the shared account cleanup, so the record, password hash, linked identities,
/// sessions, unused login codes and unused reset codes are removed and the username is
/// released. No password or verification code is requested: the warning is the notice.
/// @param deps Injected authentication dependencies.
/// @param jobId Correlation identifier for structured logs.
/// @return Number of accounts deleted in this run.
export function deleteExpiredInactiveUsers(deps: AuthDeps, jobId: string): number {
  const now = deps.now();
  let deleted = 0;
  for (const userId of listDeletionDueIds(deps.db, now)) {
    if (!removeInactiveAccountIfDue(deps.db, userId, now)) continue;
    deleted += 1;
    log.info({ event: "auth.inactive.deleted", jobId, userId }, "inactive account deleted");
  }
  return deleted;
}
