import { createHash } from "node:crypto";

const HIBP_RANGE_URL = "https://api.pwnedpasswords.com/range/";

/// @brief Interface for checking whether a password appears in known breach datasets.
export interface BreachChecker {
  /// @brief Returns true if the password appears in a known breach dataset.
  isBreached(password: string): Promise<boolean>;
}

/// @brief Have I Been Pwned k-anonymity range API client (sends 5-char SHA-1 prefix only).
export class HibpBreachChecker implements BreachChecker {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  /// @brief Creates an HIBP range API breach checker.
  /// @param fetchFn Fetch implementation (injectable for tests).
  /// @param timeoutMs Request timeout in milliseconds.
  public constructor(fetchFn: typeof fetch = fetch, timeoutMs = 3_000) {
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  /// @brief Checks HIBP range API without sending the password or full hash.
  /// @param password Candidate plaintext password.
  /// @return True when the SHA-1 suffix appears with a positive breach count.
  /// @throws Error when the upstream API is unreachable or returns a non-OK status.
  public async isBreached(password: string): Promise<boolean> {
    const sha1 = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
    const prefix = sha1.slice(0, 5);
    const suffix = sha1.slice(5);

    const res = await this.fetchFn(`${HIBP_RANGE_URL}${prefix}`, {
      headers: {
        "Add-Padding": "true",
        "User-Agent": "minute-auth",
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HIBP range request failed with status ${res.status}`);
    }

    const body = await res.text();
    for (const rawLine of body.split(/\r?\n/)) {
      const colon = rawLine.indexOf(":");
      if (colon <= 0) continue;
      const lineSuffix = rawLine.slice(0, colon).trim().toUpperCase();
      const count = Number.parseInt(rawLine.slice(colon + 1).trim(), 10);
      if (lineSuffix === suffix && Number.isFinite(count) && count > 0) {
        return true;
      }
    }
    return false;
  }
}

/// @brief Deterministic in-memory BreachChecker implementation for unit and integration tests.
export class InMemoryBreachChecker implements BreachChecker {
  private readonly breachedPasswords: Set<string>;
  private readonly failWith?: Error;

  /// @brief Creates an in-memory breach checker from a set of breached passwords.
  /// @param passwords Passwords treated as breached.
  /// @param failWith Optional error to throw to simulate upstream outages.
  public constructor(passwords: Iterable<string> = [], failWith?: Error) {
    this.breachedPasswords = new Set(passwords);
    this.failWith = failWith;
  }

  /// @brief Checks whether the password is in the in-memory set.
  /// @param password Candidate plaintext password.
  /// @return True if present in the breached set.
  /// @throws Error when configured with failWith.
  public async isBreached(password: string): Promise<boolean> {
    if (this.failWith) {
      throw this.failWith;
    }
    return this.breachedPasswords.has(password);
  }
}
