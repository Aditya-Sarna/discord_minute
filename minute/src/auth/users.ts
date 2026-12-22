import type { DatabaseSync } from "node:sqlite";
import { AuthError } from "./errors.js";
import { withDbTransaction } from "./tx.js";

/// @brief Stored user account record.
export type AuthUser = {
  id: string;
  username: string | null;
  email: string;
  emailVerifiedAt: number | null;
  status: "pending" | "active";
  createdAt: number;
  updatedAt: number;
};

/// @brief User record paired with its Argon2id password hash for login checks.
export type LoginCandidate = {
  user: AuthUser;
  passwordHash: string;
};

/// @brief Parameters for creating a pending user with password credentials.
export type CreatePendingUserInput = {
  id: string;
  email: string;
  passwordHash: string;
  now: number;
};

type UserSqlRow = {
  id: string;
  username: string | null;
  email: string;
  email_verified_at: number | null;
  status: "pending" | "active";
  created_at: number;
  updated_at: number;
};

function mapUser(row: UserSqlRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    emailVerifiedAt: row.email_verified_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/// @brief Inserts a pending user and its credential row inside one transaction.
/// @param db Open SQLite database handle.
/// @param input User identifiers, normalized lowercase email, and Argon2id hash.
/// @return Newly created pending AuthUser.
/// @throws AuthError with EMAIL_TAKEN or USERNAME_TAKEN on unique constraint violation.
export function createPendingUserWithCredential(
  db: DatabaseSync,
  input: CreatePendingUserInput,
): AuthUser {
  try {
    withDbTransaction(db, () => {
      db.prepare(
        "INSERT INTO users (id, username, email, email_verified_at, status, created_at, updated_at) VALUES (?, NULL, ?, NULL, 'pending', ?, ?)",
      ).run(input.id, input.email, input.now, input.now);
      db.prepare("INSERT INTO credentials (user_id, password_hash) VALUES (?, ?)").run(
        input.id,
        input.passwordHash,
      );
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("users.email")) {
      throw new AuthError("EMAIL_TAKEN", "An account with this email already exists.");
    }
    if (msg.includes("users.username")) {
      throw new AuthError("USERNAME_TAKEN", "That username is already taken.");
    }
    throw err;
  }
  return {
    id: input.id,
    username: null,
    email: input.email,
    emailVerifiedAt: null,
    status: "pending",
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/// @brief Removes pending signup records older than the configured expiry cutoff.
/// @param db Open SQLite database handle.
/// @param cutoff Timestamp before which pending records expire.
export function deleteExpiredPendingUsers(db: DatabaseSync, cutoff: number): void {
  db.prepare("DELETE FROM users WHERE status = 'pending' AND created_at < ?").run(cutoff);
}

/// @brief Checks whether a normalized email belongs to an active or pending account.
/// @param db Open SQLite database handle.
/// @param email Lowercase normalized email address.
/// @return True when a user row has this email.
export function emailExists(db: DatabaseSync, email: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM users WHERE email = ?").get(email));
}

/// @brief Looks up a user by unique id.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @return AuthUser if found, otherwise undefined.
export function findUserById(db: DatabaseSync, userId: string): AuthUser | undefined {
  const row = db
    .prepare(
      "SELECT id, username, email, email_verified_at, status, created_at, updated_at FROM users WHERE id = ?",
    )
    .get(userId) as UserSqlRow | undefined;
  return row ? mapUser(row) : undefined;
}

/// @brief Looks up a user and stored password hash by case-insensitive username or email.
/// @param db Open SQLite database handle.
/// @param username Username to search.
/// @return User and password hash pair if present, otherwise undefined.
export function findLoginCandidateByIdentifier(
  db: DatabaseSync,
  username: string,
): LoginCandidate | undefined {
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.email, u.email_verified_at, u.status, u.created_at, u.updated_at, c.password_hash
       FROM users u JOIN credentials c ON c.user_id = u.id WHERE u.username = ? COLLATE NOCASE OR u.email = lower(?)`,
    )
    .get(username, username) as (UserSqlRow & { password_hash: string }) | undefined;
  return row ? { user: mapUser(row), passwordHash: row.password_hash } : undefined;
}

/// @brief Marks a user's email verified and assigns a unique username.
/// @param db Open SQLite database handle.
/// @param userId User identifier.
/// @param now Current epoch timestamp in milliseconds.
/// @return Updated AuthUser if found, otherwise undefined.
export function activateUserEmail(db: DatabaseSync, userId: string, now: number, username: string): AuthUser | undefined {
  db.prepare("UPDATE users SET username = ?, email_verified_at = COALESCE(email_verified_at, ?), status = 'active', updated_at = ? WHERE id = ? AND status = 'pending'").run(username, now, now, userId);
  return findUserById(db, userId);
}

/// @brief Removes a pending signup whose verification email could not be delivered.
/// @param db Open SQLite database handle.
/// @param userId Pending user identifier.
export function deletePendingUser(db: DatabaseSync, userId: string): void {
  db.prepare("DELETE FROM users WHERE id = ? AND status = 'pending'").run(userId);
}
/// @brief Persists a username change for an active account.
/// @param db Open SQLite database handle.
/// @param userId Active user identifier.
/// @param username Validated username.
/// @param now Current epoch timestamp in milliseconds.
/// @return Updated user record.
/// @throws AuthError with USERNAME_TAKEN when another account owns the name.
export function updateUsername(
  db: DatabaseSync,
  userId: string,
  username: string,
  now: number,
): AuthUser {
  try {
    const result = db
      .prepare("UPDATE users SET username = ?, username_changed_at = ?, updated_at = ? WHERE id = ? AND status = 'active' AND username_changed_at IS NULL")
      .run(username, now, now, userId);
    if (result.changes !== 1) {
      const existing = db.prepare("SELECT username_changed_at FROM users WHERE id = ? AND status = 'active'").get(userId) as { username_changed_at: number | null } | undefined;
      if (existing && existing.username_changed_at !== null) throw new AuthError("USERNAME_INVALID", "Your username can only be changed once.");
      throw new AuthError("SESSION_REQUIRED", "Authentication required.");
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "";
    if (message.includes("users.username")) {
      throw new AuthError("USERNAME_TAKEN", "That username is already taken.");
    }
    throw err;
  }
  const user = findUserById(db, userId);
  if (!user) throw new AuthError("SESSION_REQUIRED", "Authentication required.");
  return user;
}
