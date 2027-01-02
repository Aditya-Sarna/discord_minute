import type { DatabaseSync } from "node:sqlite";

/// @brief Initializes all authentication tables and indexes in SQLite.
/// @param db Open node:sqlite DatabaseSync connection.
export function initAuthSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE COLLATE NOCASE,
      email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
      email_verified_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('pending', 'active')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      username_changed_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS credentials (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      password_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS otp_challenges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'login', 'reset', 'delete')),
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
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      PRIMARY KEY (provider, provider_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_identities_user
      ON oauth_identities(user_id);
  `);
  const usernameColumn = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string; notnull: number }>;
  if (usernameColumn.find((column) => column.name === "username")?.notnull === 1) {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`
      CREATE TABLE users_migrated (
        id TEXT PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE,
        email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
        email_verified_at INTEGER, status TEXT NOT NULL CHECK (status IN ('pending', 'active')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, username_changed_at INTEGER
      );
      INSERT INTO users_migrated (id, username, email, email_verified_at, status, created_at, updated_at)
        SELECT id, CASE WHEN status = 'pending' THEN NULL ELSE username END, email, email_verified_at, status, created_at, updated_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_migrated RENAME TO users;
      PRAGMA foreign_keys = ON;
    `);
  }
  // Existing databases need a table rebuild because SQLite cannot alter a CHECK constraint.
  const otpTable = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'otp_challenges'",
  ).get() as { sql: string } | undefined;
  if (otpTable && !otpTable.sql.includes("'delete'")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE otp_challenges_migrated (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'login', 'reset', 'delete')),
          code_hmac TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL,
          consumed_at INTEGER,
          created_at INTEGER NOT NULL,
          last_sent_at INTEGER NOT NULL
        );
        INSERT INTO otp_challenges_migrated
          (id, user_id, purpose, code_hmac, expires_at, attempts, max_attempts, consumed_at, created_at, last_sent_at)
        SELECT id, user_id, purpose, code_hmac, expires_at, attempts, max_attempts, consumed_at, created_at, last_sent_at
        FROM otp_challenges;
        DROP TABLE otp_challenges;
        ALTER TABLE otp_challenges_migrated RENAME TO otp_challenges;
        CREATE INDEX idx_otp_challenges_user ON otp_challenges(user_id, purpose, created_at);
      `);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  const userColumns = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!userColumns.some((column) => column.name === "username_changed_at")) {
    db.exec("ALTER TABLE users ADD COLUMN username_changed_at INTEGER");
  }
  const oauthColumns = db.prepare("PRAGMA table_info(oauth_identities)").all() as Array<{ name: string }>;
  if (!oauthColumns.some((column) => column.name === "created_at")) {
    db.exec("ALTER TABLE oauth_identities ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE oauth_identities SET created_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE created_at = 0");
  }
  const lifecycleColumns = [
    "last_successful_signin_at",
    "deactivated_at",
    "inactivity_warning_reserved_at",
    "inactivity_warning_sent_at",
    "deletion_due_at",
  ];
  const presentColumns = new Set(
    (db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  for (const column of lifecycleColumns) {
    if (!presentColumns.has(column)) db.exec(`ALTER TABLE users ADD COLUMN ${column} INTEGER`);
  }
  if (!presentColumns.has("last_successful_signin_at")) {
    db.exec(
      "UPDATE users SET last_successful_signin_at = (SELECT MAX(created_at) FROM sessions WHERE sessions.user_id = users.id)",
    );
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_users_inactivity
      ON users(status, deactivated_at, last_successful_signin_at);
    CREATE INDEX IF NOT EXISTS idx_users_deletion_due
      ON users(deletion_due_at) WHERE deletion_due_at IS NOT NULL;
  `);
}
