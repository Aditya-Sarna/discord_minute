import { Algorithm, hash, verify, type Options } from "@node-rs/argon2";

/// @brief OWASP-compliant Argon2id hashing parameters for Minute passwords.
export const ARGON2_OPTIONS: Options = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};

/// @brief Hashes a plaintext password using Argon2id.
/// @param password Plaintext password string.
/// @return Full PHC-encoded Argon2id hash string.
export async function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

/// @brief Verifies a plaintext password against a stored Argon2id PHC hash.
/// @param encodedHash Stored Argon2id PHC hash string.
/// @param password Candidate plaintext password.
/// @return True when the password matches the hash, false otherwise.
export async function verifyPassword(encodedHash: string, password: string): Promise<boolean> {
  if (!encodedHash || !password) {
    return false;
  }
  try {
    return await verify(encodedHash, password);
  } catch {
    return false;
  }
}
