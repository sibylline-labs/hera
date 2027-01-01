/**
 * Internal schema and raw-SQL expiry helpers for `_hera_revocations`, a lightweight,
 * credential-free tombstone ledger for caller-keyed resources whose revocation can arrive
 * before creation.
 */
export const HERA_REVOCATIONS_DDL = [
  `CREATE TABLE IF NOT EXISTS _hera_revocations (
    namespace TEXT NOT NULL,
    id TEXT NOT NULL,
    revoked_at INTEGER NOT NULL,
    expires_at INTEGER,
    PRIMARY KEY (namespace, id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hera_revocations_expiry
    ON _hera_revocations (expires_at) WHERE expires_at IS NOT NULL`,
] as const

/** Earliest non-null revocation expiry strictly after `afterMs`, or `null` when none is due. */
export function readNextRevocationExpiryAt(sql: SqlStorage, afterMs = -Infinity): number | null {
  const after = Math.max(afterMs, Number.MIN_SAFE_INTEGER)
  const [row] = sql
    .exec(
      "SELECT MIN(expires_at) AS at FROM _hera_revocations WHERE expires_at IS NOT NULL AND expires_at > ?",
      after
    )
    .toArray() as Array<{ at: number | null }>
  const at = row?.at
  return typeof at === "number" && Number.isFinite(at) ? at : null
}

/** Deletes expired revocations (`expires_at <= nowMs`), optionally scoped to one `namespace`. */
export function pruneExpiredRevocations(sql: SqlStorage, nowMs: number, namespace?: string): number {
  const rows =
    namespace === undefined
      ? sql
          .exec("DELETE FROM _hera_revocations WHERE expires_at IS NOT NULL AND expires_at <= ? RETURNING id", nowMs)
          .toArray()
      : sql
          .exec(
            "DELETE FROM _hera_revocations WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ? RETURNING id",
            namespace,
            nowMs
          )
          .toArray()
  return rows.length
}
