import { AuthError } from "../errors.js";
import type { EmailSender } from "./types.js";

const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";

/// @brief Configuration options for BrevoEmailSender.
export type BrevoEmailOptions = {
  apiKey: string;
  senderEmail: string;
  senderName: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
};

/// @brief Production EmailSender backed by the Brevo transactional email HTTP API.
export class BrevoEmailSender implements EmailSender {
  private readonly apiKey: string;
  private readonly senderEmail: string;
  private readonly senderName: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  /// @brief Creates a BrevoEmailSender.
  /// @param opts Brevo API key, sender identity, and optional fetch/timeout overrides.
  /// @throws Error when apiKey is empty.
  public constructor(opts: BrevoEmailOptions) {
    if (!opts.apiKey) {
      throw new Error("BrevoEmailSender requires a non-empty API key");
    }
    this.apiKey = opts.apiKey;
    this.senderEmail = opts.senderEmail;
    this.senderName = opts.senderName;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
  }

  /// @brief Sends a transactional email via Brevo SMTP API.
  /// @param to Recipient email address.
  /// @param subject Email subject line.
  /// @param textBody Plain-text email body.
  /// @param htmlBody HTML email body.
  /// @throws AuthError with code EMAIL_SEND_FAILED on network or non-2xx errors.
  public async send(
    to: string,
    subject: string,
    textBody: string,
    htmlBody: string,
  ): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchFn(BREVO_SEND_URL, {
        method: "POST",
        headers: {
          "accept": "application/json",
          "content-type": "application/json",
          "api-key": this.apiKey,
        },
        body: JSON.stringify({
          sender: { name: this.senderName, email: this.senderEmail },
          to: [{ email: to }],
          subject,
          textContent: textBody,
          htmlContent: htmlBody,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new AuthError("EMAIL_SEND_FAILED", "Could not deliver verification email.");
    }

    if (!res.ok) {
      throw new AuthError("EMAIL_SEND_FAILED", "Could not deliver verification email.");
    }
  }
}
