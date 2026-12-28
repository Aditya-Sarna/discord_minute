import { listActiveSessionsForUser } from "./session-list.js";
import { sessionLimitsMs } from "./session-limits.js";
import type { AuthDeps } from "./types.js";

/// @brief Device session summary returned by GET /auth/devices.
export type DeviceSummary = { deviceId: string; createdAt: number; lastSeenAt: number; current: boolean };

/// @brief Lists active device sessions for the authenticated user.
/// @param deps Injected authentication dependencies.
/// @param userId Authenticated user identifier.
/// @param currentDeviceId Current session's device identifier.
/// @return Array of active device summaries.
export function listUserDevices(deps: AuthDeps, userId: string, currentDeviceId: string): DeviceSummary[] {
  return listActiveSessionsForUser(deps.db, userId, deps.now(), sessionLimitsMs(deps.config)).map((session) => ({
    deviceId: session.deviceId,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    current: session.deviceId === currentDeviceId,
  }));
}
