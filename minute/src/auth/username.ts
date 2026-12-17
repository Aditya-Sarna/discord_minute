import { AuthError } from "./errors.js";
import { USERNAME_ADJECTIVES, USERNAME_NOUNS } from "./word-lists.js";

const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,20}$/;

/// @brief Generates a Reddit-style default username (adjective_noun_1234).
/// @param randomInt Function returning a random integer in [0, max).
/// @return Generated username matching USERNAME_PATTERN.
export function generateDefaultUsername(randomInt: (max: number) => number): string {
  const adjective = USERNAME_ADJECTIVES[randomInt(USERNAME_ADJECTIVES.length)];
  const noun = USERNAME_NOUNS[randomInt(USERNAME_NOUNS.length)];
  const digits = randomInt(10_000).toString().padStart(4, "0");
  return `${adjective}_${noun}_${digits}`;
}

/// @brief Checks whether a username meets length and character constraints.
/// @param username Candidate username string.
/// @return True when username is 3-20 chars of letters, digits, or underscores.
export function isValidUsername(username: string): boolean {
  return USERNAME_PATTERN.test(username);
}

/// @brief Validates and normalizes (trims) a user-supplied username.
/// @param username Candidate username string.
/// @return Trimmed valid username.
/// @throws AuthError with code USERNAME_INVALID when format rules fail.
export function assertValidUsername(username: string): string {
  const trimmed = username.trim();
  if (!isValidUsername(trimmed)) {
    throw new AuthError(
      "USERNAME_INVALID",
      "Username must be 3-20 characters using letters, numbers, or underscores.",
    );
  }
  return trimmed;
}
