import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deletionDeadline,
  inactivityBaseline,
  isDeletionDue,
  isInactive,
  isReservationStale,
  subtractYears,
} from "../src/auth/inactivity-rules.js";
import { formatUtcDateTime, renderInactivityWarningEmail } from "../src/auth/inactive-email.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 5, 15, 12, 0, 0);

test("subtractYears removes one calendar year in UTC", () => {
  assert.equal(subtractYears(NOW, 1), Date.UTC(2026, 5, 15, 12, 0, 0));
});

test("subtractYears moves 29 February to 1 March of a non-leap year", () => {
  const leapDay = Date.UTC(2028, 1, 29, 0, 0, 0);
  assert.equal(subtractYears(leapDay, 1), Date.UTC(2027, 2, 1, 0, 0, 0));
});

test("inactivityBaseline uses the last sign-in, else the creation time", () => {
  assert.equal(inactivityBaseline(500, 100), 500);
  assert.equal(inactivityBaseline(null, 100), 100);
});

test("isInactive is true at exactly one year and false one millisecond sooner", () => {
  const cutoff = subtractYears(NOW, 1);
  assert.equal(isInactive(cutoff, 0, NOW), true);
  assert.equal(isInactive(cutoff + 1, 0, NOW), false);
});

test("isInactive counts from account creation when the user never signed in", () => {
  const cutoff = subtractYears(NOW, 1);
  assert.equal(isInactive(null, cutoff, NOW), true);
  assert.equal(isInactive(null, cutoff + DAY, NOW), false);
});

test("isInactive ignores an old creation date when a recent sign-in exists", () => {
  const recent = NOW - 10 * DAY;
  assert.equal(isInactive(recent, 0, NOW), false);
});

test("deletionDeadline is exactly 14 days after the successful send", () => {
  const sentAt = Date.UTC(2027, 0, 1, 9, 30, 0);
  assert.equal(deletionDeadline(sentAt), sentAt + 14 * DAY);
  assert.equal(deletionDeadline(sentAt, 7), sentAt + 7 * DAY);
});

test("isDeletionDue needs deactivation, a sent warning and a passed deadline", () => {
  const due = NOW - 1;
  const ready = { deactivatedAt: NOW - 20 * DAY, warningSentAt: NOW - 15 * DAY, deletionDueAt: due };
  assert.equal(isDeletionDue(ready, NOW), true);
  assert.equal(isDeletionDue({ ...ready, deletionDueAt: NOW }, NOW), true);
  assert.equal(isDeletionDue({ ...ready, deletionDueAt: NOW + 1 }, NOW), false);
  assert.equal(isDeletionDue({ ...ready, deactivatedAt: null }, NOW), false);
  assert.equal(isDeletionDue({ ...ready, warningSentAt: null }, NOW), false);
  assert.equal(isDeletionDue({ ...ready, deletionDueAt: null }, NOW), false);
});

test("isReservationStale is false without a reservation and true only past the limit", () => {
  assert.equal(isReservationStale(null, NOW), false);
  assert.equal(isReservationStale(NOW - 30 * 60_000, NOW), false);
  assert.equal(isReservationStale(NOW - 30 * 60_000 - 1, NOW), true);
  assert.equal(isReservationStale(NOW - 6 * 60_000, NOW, 5), true);
});

test("formatUtcDateTime prints the date and time to the minute in UTC", () => {
  assert.equal(formatUtcDateTime(Date.UTC(2027, 0, 4, 9, 30, 59)), "2027-01-04 09:30 UTC");
});

test("warning email states the deadline and that a reply does not keep the account", () => {
  const deadline = Date.UTC(2027, 0, 15, 9, 30, 0);
  const email = renderInactivityWarningEmail(deadline);
  assert.match(email.subject, /deleted unless you sign in/);
  assert.match(email.textBody, /2027-01-15 09:30 UTC/);
  assert.match(email.htmlBody, /2027-01-15 09:30 UTC/);
  assert.match(email.textBody, /Replying to this email does not keep your account/);
  assert.match(email.textBody, /only warning/);
});

test("warning email holds no code, link or secret", () => {
  const email = renderInactivityWarningEmail(Date.UTC(2027, 0, 15, 9, 30, 0));
  for (const body of [email.textBody, email.htmlBody]) {
    assert.doesNotMatch(body, /https?:\/\//i);
    assert.doesNotMatch(body, /\b\d{6}\b/);
    assert.doesNotMatch(body, /password|token/i);
  }
});
