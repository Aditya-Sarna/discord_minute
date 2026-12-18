import type { DatabaseSync } from "node:sqlite";

/// @brief Initializes all authentication tables and indexes in SQLite.
/// @param db Open node:sqlite DatabaseSync connection.
export function initAuthSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
      email_verified_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('pending', 'active')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS credentials (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      password_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS otp_challenges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'login')),
      code_hmac TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL,
      last_sent_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_otp_challenges_user
      ON otp_challenges(user_id, purpose, created_at);

    CREATE TABLE IF NOT EXISTS sessions (
      id_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revoked_reason TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_active_device
      ON sessions(user_id, device_id)
      WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_sessions_user_active
      ON sessions(user_id, revoked_at, last_seen_at);

    CREATE TABLE IF NOT EXISTS oauth_identities (
      provider TEXT NOT NULL,
      provider_user_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email_verified INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (provider, provider_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_identities_user
      ON oauth_identities(user_id);
  `);
}
