import type { DatabaseSync } from "node:sqlite";

/// @brief Runs a synchronous SQLite callback inside an immediate transaction.
/// @param db Open SQLite database handle.
/// @param fn Synchronous unit of work to execute atomically.
/// @return Return value of fn.
export function withDbTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err: unknown) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors after failed statement
    }
    throw err;
  }
}
