/// @brief Record of an email captured by InMemoryEmailSender.
export type SentEmail = {
  to: string;
  subject: string;
  textBody: string;
  htmlBody: string;
};

/// @brief Abstraction for sending transactional authentication emails.
export interface EmailSender {
  /// @brief Sends a plain-text and HTML email to one recipient.
  send(to: string, subject: string, textBody: string, htmlBody: string): Promise<void>;
}
