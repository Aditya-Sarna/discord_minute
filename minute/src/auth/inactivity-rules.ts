const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

/// @brief Years without a successful sign-in before an account is deactivated.
export const INACTIVITY_YEARS = 1;

/// @brief Days a deactivated user has to sign in, counted from the successful warning send.
export const GRACE_DAYS = 14;

/// @brief Default minutes after which an unfinished warning reservation counts as stale.
export const DEFAULT_RESERVATION_STALE_MINUTES = 30;

/// @brief Lifecycle columns of one user that decide whether deletion is due.
export type DeletionState = {
  deactivatedAt: number | null;
  warningSentAt: number | null;
  deletionDueAt: number | null;
};

/// @brief Subtracts whole calendar years from a timestamp, in UTC.
/// @param timestamp Epoch milliseconds.
/// @param years Number of calendar years to subtract.
/// @return Epoch milliseconds. A 29 February lands on 1 March of a non-leap year.
export function subtractYears(timestamp: number, years: number): number {
  const date = new Date(timestamp);
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.getTime();
}

/// @brief Picks the moment the inactivity clock starts for a user.
/// @param lastSuccessfulSigninAt Last completed sign-in, or null if the user never signed in.
/// @param createdAt Account creation time.
/// @return The last successful sign-in, or the creation time when there is none.
export function inactivityBaseline(
  lastSuccessfulSigninAt: number | null,
  createdAt: number,
): number {
  if (lastSuccessfulSigninAt === null) {
    return createdAt;
  }
  return lastSuccessfulSigninAt;
}

/// @brief Tells whether a user has gone a full inactivity period without a successful sign-in.
/// @param lastSuccessfulSigninAt Last completed sign-in, or null if the user never signed in.
/// @param createdAt Account creation time.
/// @param now Current time in epoch milliseconds.
/// @param years Inactivity period in calendar years.
/// @return True when the baseline is at or before the cutoff.
export function isInactive(
  lastSuccessfulSigninAt: number | null,
  createdAt: number,
  now: number,
  years: number = INACTIVITY_YEARS,
): boolean {
  const baseline = inactivityBaseline(lastSuccessfulSigninAt, createdAt);
  return baseline <= subtractYears(now, years);
}

/// @brief Computes when a deactivated account is deleted if the user does not sign in.
/// @param warningSentAt Time the warning email was successfully sent.
/// @param graceDays Days the user has to sign in.
/// @return Epoch milliseconds exactly graceDays after the send.
export function deletionDeadline(warningSentAt: number, graceDays: number = GRACE_DAYS): number {
  return warningSentAt + graceDays * MS_PER_DAY;
}

/// @brief Tells whether an account may be deleted now.
/// @param state Deactivation, warning and deadline columns of the user.
/// @param now Current time in epoch milliseconds.
/// @return True only when the user is deactivated, a warning was really sent, and the deadline passed.
export function isDeletionDue(state: DeletionState, now: number): boolean {
  if (state.deactivatedAt === null) {
    return false;
  }
  if (state.warningSentAt === null) {
    return false;
  }
  if (state.deletionDueAt === null) {
    return false;
  }
  return state.deletionDueAt <= now;
}

/// @brief Tells whether a warning reservation was left unfinished for too long.
/// @param reservedAt Time the reservation was made, or null if there is none.
/// @param now Current time in epoch milliseconds.
/// @param staleMinutes Minutes before a reservation counts as stale.
/// @return True when a reservation exists and is older than staleMinutes.
export function isReservationStale(
  reservedAt: number | null,
  now: number,
  staleMinutes: number = DEFAULT_RESERVATION_STALE_MINUTES,
): boolean {
  if (reservedAt === null) {
    return false;
  }
  return now - reservedAt > staleMinutes * MS_PER_MINUTE;
}
