import type { DatabaseSync } from "node:sqlite";
import { AuthError } from "./errors.js";
import { revokeExpiredSessionsForUser } from "./session-writes.js";
import { withDbTransaction } from "./tx.js";
import type { AuthUser } from "./users.js";

/// @brief Persisted user session record.
export type AuthSession = {
  idHash: string;
  userId: string;
  deviceId: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
};

/// @brief Joined session and owning user record returned on token lookup.
export type SessionWithUser = { session: AuthSession; user: AuthUser };

/// @brief Parameters for creating a session while enforcing the per-account device limit.
export type CreateSessionInput = {
  idHash: string;
  userId: string;
  deviceId: string;
  maxDevices: number;
  limitMode: "evict_oldest" | "block";
  now: number;
  idleTimeoutMs: number;
  maxSessionMs: number;
};

/// @brief Result of creating a session, including any evicted oldest session.
export type CreateSessionResult = { session: AuthSession; evictedSession?: AuthSession };

type SessionSqlRow = {
  id_hash: string;
  user_id: string;
  device_id: string;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
};

function mapSession(row: SessionSqlRow): AuthSession {
  return {
    idHash: row.id_hash,
    userId: row.user_id,
    deviceId: row.device_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
  };
}

/// @brief Atomically ends expired sessions, replaces any same-device session, enforces device limits, and inserts a session.
///
/// Sessions past the idle limit or the maximum age are revoked first, so they never count toward the limit.
/// @param db Open SQLite database handle.
/// @param input Session creation parameters and device limit policy.
/// @return Created session and optionally evicted oldest session.
/// @throws AuthError with code DEVICE_LIMIT_REACHED when limitMode is "block" and limit is reached.
export function createSessionWithDeviceLimit(db: DatabaseSync, input: CreateSessionInput): CreateSessionResult {
  return withDbTransaction(db, () => {
    revokeExpiredSessionsForUser(db, input.userId, input.now, input);
    db.prepare(
      "UPDATE sessions SET revoked_at = ?, revoked_reason = 'replaced' WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL",
    ).run(input.now, input.userId, input.deviceId);

    const active = db
      .prepare(
        "SELECT id_hash, user_id, device_id, created_at, last_seen_at, revoked_at, revoked_reason FROM sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at ASC, created_at ASC",
      )
      .all(input.userId) as SessionSqlRow[];

    let evictedSession: AuthSession | undefined;
    if (active.length >= input.maxDevices) {
      if (input.limitMode === "block") {
        throw new AuthError("DEVICE_LIMIT_REACHED", "Maximum number of signed-in devices reached.");
      }
      const oldest = active[0];
      if (oldest) {
        db.prepare("UPDATE sessions SET revoked_at = ?, revoked_reason = 'device_limit' WHERE id_hash = ? AND revoked_at IS NULL").run(
          input.now,
          oldest.id_hash,
        );
        evictedSession = { ...mapSession(oldest), revokedAt: input.now, revokedReason: "device_limit" };
      }
    }

    db.prepare(
      "INSERT INTO sessions (id_hash, user_id, device_id, created_at, last_seen_at, revoked_at, revoked_reason) VALUES (?, ?, ?, ?, ?, NULL, NULL)",
    ).run(input.idHash, input.userId, input.deviceId, input.now, input.now);

    return {
      session: {
        idHash: input.idHash,
        userId: input.userId,
        deviceId: input.deviceId,
        createdAt: input.now,
        lastSeenAt: input.now,
        revokedAt: null,
        revokedReason: null,
      },
      evictedSession,
    };
  });
}

/// @brief Looks up a session and its user by hashed session token.
/// @param db Open SQLite database handle.
/// @param idHash SHA-256 hex digest of the raw session token.
/// @return SessionWithUser if found, otherwise undefined.
export function findSessionByTokenHash(db: DatabaseSync, idHash: string): SessionWithUser | undefined {
  const row = db
    .prepare(
      `SELECT s.id_hash, s.user_id, s.device_id, s.created_at, s.last_seen_at, s.revoked_at, s.revoked_reason,
              u.id, u.username, u.email, u.email_verified_at, u.status, u.created_at AS u_created_at, u.updated_at AS u_updated_at
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`,
    )
    .get(idHash) as
    | (SessionSqlRow & {
        id: string;
        username: string;
        email: string;
        email_verified_at: number | null;
        status: "pending" | "active";
        u_created_at: number;
        u_updated_at: number;
      })
    | undefined;
  if (!row) return undefined;
  return {
    session: mapSession(row),
    user: {
      id: row.id,
      username: row.username,
      email: row.email,
      emailVerifiedAt: row.email_verified_at,
      status: row.status,
      createdAt: row.u_created_at,
      updatedAt: row.u_updated_at,
    },
  };
}
