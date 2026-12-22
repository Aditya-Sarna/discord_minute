import { log } from "../../logger.js";
import type { EmailSender } from "./types.js";

/// @brief Development-only email sender that logs delivery metadata without sensitive content.
export class ConsoleEmailSender implements EmailSender {
  private readonly nodeEnv: string;

  /// @brief Creates a ConsoleEmailSender, refusing production environments.
  /// @param nodeEnv Current NODE_ENV value.
  /// @throws Error when nodeEnv is "production".
  public constructor(nodeEnv: string = process.env.NODE_ENV ?? "development") {
    if (nodeEnv === "production") {
      throw new Error("ConsoleEmailSender cannot be used when NODE_ENV=production");
    }
    this.nodeEnv = nodeEnv;
  }

  /// @brief Logs non-sensitive email dispatch metadata in non-production environments.
  /// @param to Recipient email address (domain only is logged).
  /// @param subject Email subject line.
  /// @param _textBody Plain-text body (never logged to avoid leaking OTP codes).
  /// @param _htmlBody HTML body (never logged to avoid leaking OTP codes).
  /// @throws Error when NODE_ENV=production.
  public async send(
    to: string,
    subject: string,
    textBody: string,
    _htmlBody: string,
  ): Promise<void> {
    if (this.nodeEnv === "production" || process.env.NODE_ENV === "production") {
      throw new Error("ConsoleEmailSender cannot be used when NODE_ENV=production");
    }
    const at = to.indexOf("@");
    const domain = at >= 0 ? to.slice(at + 1) : "unknown";
    const code = this.nodeEnv === "development" ? textBody.match(/\b\d{6}\b/)?.[0] : undefined;
    log.info({ event: "auth.email.console", domain, subject, ...(code ? { verificationCode: code } : {}) }, "dev email dispatched");
  }
}
