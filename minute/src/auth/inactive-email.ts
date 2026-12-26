/// @brief Rendered plain-text and HTML parts of the inactivity warning email.
export type InactivityWarningEmail = {
  subject: string;
  textBody: string;
  htmlBody: string;
};

/// @brief Formats a timestamp as a UTC date and time, for example "2027-01-04 09:30 UTC".
/// @param timestamp Epoch milliseconds.
/// @return Date and time to the minute, in UTC.
export function formatUtcDateTime(timestamp: number): string {
  const iso = new Date(timestamp).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/// @brief Renders the single inactivity warning email.
///
/// The email holds no password, verification code, reset link or sign-in link.
/// @param deletionDeadlineAt When the account will be deleted, in epoch milliseconds.
/// @return Subject, plain-text body, and HTML body.
export function renderInactivityWarningEmail(deletionDeadlineAt: number): InactivityWarningEmail {
  const deadline = formatUtcDateTime(deletionDeadlineAt);
  const subject = "Your Minute account will be deleted unless you sign in";
  const lines = [
    "Your Minute account has had no sign-in for a year, so it was deactivated and signed out.",
    `It will be permanently deleted on ${deadline} unless you sign in before then.`,
    "To keep it, sign in to Minute the usual way and enter the verification code we email you.",
    "Replying to this email does not keep your account.",
    "This is the only warning we will send.",
  ];
  const textBody = lines.join("\n\n");
  const htmlBody = lines.map((line) => `<p>${line}</p>`).join("");
  return { subject, textBody, htmlBody };
}
