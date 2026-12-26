import { log } from "../logger.js";
import { renderInactivityWarningEmail } from "./inactive-email.js";
import { deletionDeadline } from "./inactivity-rules.js";
import {
  clearWarningReservation,
  listStaleReservationIds,
  listWarningCandidates,
  markWarningSent,
  reserveWarning,
} from "./inactivity-store.js";
import type { AuthDeps } from "./types.js";

const MINUTE_MS = 60_000;

/// @brief Counts describing one warning pass.
export type WarningSummary = { sent: number; failed: number; skipped: number; stale: number };

function errName(err: unknown): string {
  return err instanceof Error ? err.name : "UnknownError";
}

/// @brief Sends the single inactivity warning to each deactivated user: reserve, send, then mark sent.
///
/// A user is reserved before the email goes out so no other run can pick them. The
/// warning is marked sent, and the 14 days start, only after the send succeeds. A failed
/// send clears the reservation so a later run retries. Stale reservations are never retried.
/// @param deps Injected authentication dependencies.
/// @param jobId Correlation identifier for structured logs.
/// @return Counts of sent, failed, skipped and stale warnings.
export async function sendInactivityWarnings(deps: AuthDeps, jobId: string): Promise<WarningSummary> {
  const summary: WarningSummary = { sent: 0, failed: 0, skipped: 0, stale: 0 };
  const staleBefore = deps.now() - deps.config.inactivityReservationStaleMinutes * MINUTE_MS;
  for (const userId of listStaleReservationIds(deps.db, staleBefore)) {
    summary.stale += 1;
    log.warn({ event: "auth.inactive.warning_stale", jobId, userId }, "warning reservation left unfinished");
  }

  for (const candidate of listWarningCandidates(deps.db, deps.config.inactivityMaxEmailsPerRun)) {
    const reservedAt = deps.now();
    if (!reserveWarning(deps.db, candidate.id, reservedAt)) {
      summary.skipped += 1;
      continue;
    }
    const mail = renderInactivityWarningEmail(deletionDeadline(reservedAt));
    try {
      await deps.emailSender.send(candidate.email, mail.subject, mail.textBody, mail.htmlBody);
    } catch (err: unknown) {
      clearWarningReservation(deps.db, candidate.id);
      summary.failed += 1;
      log.warn(
        { event: "auth.inactive.warning_failed", jobId, userId: candidate.id, errName: errName(err) },
        "inactivity warning failed",
      );
      continue;
    }
    const sentAt = deps.now();
    try {
      if (markWarningSent(deps.db, candidate.id, sentAt, deletionDeadline(sentAt))) {
        summary.sent += 1;
        log.info({ event: "auth.inactive.warning_sent", jobId, userId: candidate.id }, "inactivity warning sent");
      } else {
        summary.skipped += 1;
      }
    } catch (err: unknown) {
      summary.stale += 1;
      log.error(
        { event: "auth.inactive.warning_unrecorded", jobId, userId: candidate.id, errName: errName(err) },
        "warning sent but not recorded",
      );
    }
  }
  return summary;
}
