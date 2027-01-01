/**
 * Internal SQLite tables for `HeraResourceFence`:
 *  - `_hera_resource_fences`: one row per logical resource fence key, holding irreversible close
 *    time (`closed_at`) and the strictly monotonic floor of abandoned/timed-out remote RPC windows
 *    (`abandoned_until`).
 *  - `_hera_resource_fence_attempts`: one row per live in-flight attempt token, removed when that
 *    specific attempt finishes cleanly or is abandoned.
 */
export const HERA_FENCES_DDL = [
  `CREATE TABLE IF NOT EXISTS _hera_resource_fences (
    fence_key TEXT NOT NULL PRIMARY KEY,
    closed_at INTEGER,
    abandoned_until INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS _hera_resource_fence_attempts (
    fence_key TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    lease_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (fence_key, attempt_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hera_fence_attempts_lease
    ON _hera_resource_fence_attempts (fence_key, lease_until)`,
] as const
