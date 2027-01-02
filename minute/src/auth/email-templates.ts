import type { OtpPurpose } from "./challenges.js";

/// @brief Rendered plain-text and HTML email message parts.
export type RenderedEmail = {
  subject: string;
  textBody: string;
  htmlBody: string;
};

/// @brief Renders an OTP verification email with the code on its own line for autofill.
/// @param purpose The operation the OTP authorizes (signup, login, reset, or deletion).
/// @param code Six-digit verification code.
/// @param ttlMinutes Code validity duration in minutes.
/// @return Subject, plain-text body, and HTML body.
export function renderOtpEmail(
  purpose: OtpPurpose,
  code: string,
  ttlMinutes: number,
): RenderedEmail {
  const action =
    purpose === "signup"
      ? "verify your Minute account"
      : purpose === "login"
        ? "sign in to Minute"
        : purpose === "delete"
          ? "confirm deletion of your Minute account"
          : "reset your Minute account password";
  const subject =
    purpose === "signup"
      ? "Your Minute signup verification code"
      : purpose === "login"
        ? "Your Minute login verification code"
        : purpose === "delete"
          ? "Your Minute account deletion verification code"
          : "Your Minute password reset verification code";
  const textBody = [
    `Use this code to ${action}:`,
    "",
    code,
    "",
    `This code expires in ${ttlMinutes} minutes. If you did not request it, ignore this email.`,
  ].join("\n");
  const htmlBody = [
    `<p>Use this code to ${action}:</p>`,
    `<p style="font-size:24px;font-weight:700;letter-spacing:2px;">${code}</p>`,
    `<p>This code expires in ${ttlMinutes} minutes. If you did not request it, ignore this email.</p>`,
  ].join("");
  return { subject, textBody, htmlBody };
}

/// @brief Renders a security notice email when a new sign-in evicts the oldest device session.
/// @return Subject, plain-text body, and HTML body.
export function renderDeviceEvictedEmail(): RenderedEmail {
  const subject = "A device was signed out of your Minute account";
  const textBody =
    "Your Minute account was signed in on a new device, so your oldest active session was signed out.";
  const htmlBody = `<p>${textBody}</p>`;
  return { subject, textBody, htmlBody };
}
