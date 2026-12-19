import type { EmailSender, SentEmail } from "./types.js";

/// @brief In-memory EmailSender for deterministic unit and integration tests.
export class InMemoryEmailSender implements EmailSender {
  /// @brief All emails sent through this instance in send order.
  public readonly sent: SentEmail[] = [];

  /// @brief Records an email in memory without network access.
  /// @param to Recipient email address.
  /// @param subject Email subject line.
  /// @param textBody Plain-text email body.
  /// @param htmlBody HTML email body.
  public async send(
    to: string,
    subject: string,
    textBody: string,
    htmlBody: string,
  ): Promise<void> {
    this.sent.push({ to, subject, textBody, htmlBody });
  }

  /// @brief Clears all recorded emails.
  public clear(): void {
    this.sent.length = 0;
  }
}
