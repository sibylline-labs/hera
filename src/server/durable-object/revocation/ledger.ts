import { SyncTx } from "../sql/sync-tx.js"
import { HeraSqlError, type HeraKeyedSyncTx, type SyncEffect } from "../types.js"

/** 100 years: caps finite retention timestamps so alarm scheduling stays inside platform limits. */
const MAX_RETENTION_MS = 100 * 365 * 86_400_000

/** Options for recording one revocation tombstone. */
export interface HeraRevocationRecordOptions {
  readonly nowMs: number
  /**
   * How long to keep the tombstone after `nowMs`. Omit, pass `null`, or pass a non-finite / negative
   * value to keep it until explicit deletion or storage purge. Re-recording never shortens an
   * existing retention window.
   */
  readonly retentionMs?: number | null | undefined
}

/** One active revocation tombstone row. */
export interface HeraRevocationEntry {
  readonly namespace: string
  readonly id: string
  readonly revokedAt: number
  readonly expiresAt: number | null
}

interface RawRevocationRow {
  readonly namespace: string
  readonly id: string
  readonly revoked_at: number
  readonly expires_at: number | null
}

function requireNonEmpty(operation: string, field: string, value: string): SyncEffect<string, HeraSqlError> {
  if (typeof value !== "string" || value.trim().length === 0) {
    return SyncTx.fail(new HeraSqlError({ operation, reason: `${field} must be a non-empty string` }))
  }
  return SyncTx.succeed(value)
}

function requireFiniteTime(operation: string, field: string, value: number): SyncEffect<number, HeraSqlError> {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SyncTx.fail(new HeraSqlError({ operation, reason: `${field} must be a finite number` }))
  }
  return SyncTx.succeed(Math.round(value))
}

function computeExpiry(nowMs: number, retentionMs: number | null | undefined): number | null {
  if (retentionMs === undefined || retentionMs === null || !Number.isFinite(retentionMs) || retentionMs < 0) {
    return null
  }
  return Math.round(nowMs + Math.min(retentionMs, MAX_RETENTION_MS))
}

function toEntry(row: RawRevocationRow): HeraRevocationEntry {
  return {
    namespace: String(row.namespace),
    id: String(row.id),
    revokedAt: Number(row.revoked_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
  }
}

/**
 * Records a credential-free revocation tombstone for `(namespace, id)` inside `tx`.
 * Retention is strictly monotonic: repeating a revocation never shortens an existing expiry, and an
 * indefinite tombstone (`expiresAt: null`) stays indefinite.
 */
export function recordRevocation<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  namespace: string,
  id: string,
  options: HeraRevocationRecordOptions
): SyncEffect<HeraRevocationEntry, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireNonEmpty("revocation.record", "namespace", namespace)
    yield* requireNonEmpty("revocation.record", "id", id)
    const nowMs = yield* requireFiniteTime("revocation.record", "nowMs", options.nowMs)
    const expiresAt = computeExpiry(nowMs, options.retentionMs)
    const rows = yield* tx.query<RawRevocationRow>(
      `INSERT INTO _hera_revocations (namespace, id, revoked_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(namespace, id) DO UPDATE SET
         revoked_at = CASE
           WHEN _hera_revocations.expires_at IS NOT NULL AND _hera_revocations.expires_at <= excluded.revoked_at
           THEN excluded.revoked_at
           ELSE _hera_revocations.revoked_at
         END,
         expires_at = CASE
           WHEN _hera_revocations.expires_at IS NULL OR excluded.expires_at IS NULL THEN NULL
           ELSE MAX(_hera_revocations.expires_at, excluded.expires_at)
         END
       RETURNING namespace, id, revoked_at, expires_at`,
      [namespace, id, nowMs, expiresAt]
    )
    const entry = rows[0]
    if (entry === undefined) {
      return yield* SyncTx.fail(
        new HeraSqlError({ operation: "revocation.record", reason: "Revocation upsert returned no row" })
      )
    }
    return toEntry(entry)
  })
}

/** Reads the live tombstone for `(namespace, id)` at `nowMs`, or `null` when absent or expired. */
export function readRevocation<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  namespace: string,
  id: string,
  nowMs: number
): SyncEffect<HeraRevocationEntry | null, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireNonEmpty("revocation.read", "namespace", namespace)
    yield* requireNonEmpty("revocation.read", "id", id)
    const at = yield* requireFiniteTime("revocation.read", "nowMs", nowMs)
    const rows = yield* tx.query<RawRevocationRow>(
      `SELECT namespace, id, revoked_at, expires_at FROM _hera_revocations
       WHERE namespace = ? AND id = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [namespace, id, at]
    )
    return rows[0] === undefined ? null : toEntry(rows[0])
  })
}

/** Whether `(namespace, id)` carries a live revocation tombstone at `nowMs`. */
export function isKeyRevoked<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  namespace: string,
  id: string,
  nowMs: number
): SyncEffect<boolean, HeraSqlError> {
  return SyncTx.map(readRevocation(tx, namespace, id, nowMs), (entry) => entry !== null)
}

/** Deletes expired tombstones (`expires_at <= nowMs`), optionally scoped to `namespace`; answers count. */
export function pruneRevocations<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  nowMs: number,
  namespace?: string
): SyncEffect<number, HeraSqlError> {
  return SyncTx.gen(function* () {
    const at = yield* requireFiniteTime("revocation.prune", "nowMs", nowMs)
    if (namespace !== undefined) yield* requireNonEmpty("revocation.prune", "namespace", namespace)
    const result =
      namespace === undefined
        ? yield* tx.exec(
            "DELETE FROM _hera_revocations WHERE expires_at IS NOT NULL AND expires_at <= ? RETURNING id",
            [at]
          )
        : yield* tx.exec(
            "DELETE FROM _hera_revocations WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ? RETURNING id",
            [namespace, at]
          )
    return result.rows.length
  })
}

/** Earliest pending tombstone expiry strictly after `afterMs`, or `null` when none exists. */
export function nextRevocationExpiryAt<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  afterMs = -Infinity
): SyncEffect<number | null, HeraSqlError> {
  return SyncTx.gen(function* () {
    const after = Math.max(afterMs, Number.MIN_SAFE_INTEGER)
    const [row] = yield* tx.query<{ at: number | null }>(
      "SELECT MIN(expires_at) AS at FROM _hera_revocations WHERE expires_at IS NOT NULL AND expires_at > ?",
      [after]
    )
    const at = row?.at
    return typeof at === "number" && Number.isFinite(at) ? at : null
  })
}
