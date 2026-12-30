import type { OperationRow } from "./store.js"

/** 100 years: a longer window is cut to it, since the platform refuses an alarm too far ahead. */
const MAX_RETENTION_MS = 100 * 365 * 86_400_000

/** When a row completed or enqueued again at `nowMs` expires; `null` keeps it. A window that is not a finite time from 0 up keeps it. */
export function expiryAt(nowMs: number, retentionMs: number | undefined): number | null {
  return retentionMs === undefined || !Number.isFinite(retentionMs) || retentionMs < 0
    ? null
    : Math.round(nowMs + Math.min(retentionMs, MAX_RETENTION_MS))
}

/**
 * Restarts a completed operation's window under the definition's current `retentionMs`: its expiry
 * moves later, never earlier, and goes when the definition declares no window. A row whose expiry
 * is unchanged is not written.
 */
export function restartRetention(sql: SqlStorage, row: OperationRow, nowMs: number, retentionMs: number | undefined): void {
  if (row.status !== "completed") return
  const next = expiryAt(nowMs, retentionMs)
  const expiresAt = next === null ? null : Math.max(next, row.expiresAt ?? next)
  if (expiresAt === row.expiresAt) return
  sql
    .exec("UPDATE _hera_operations SET expires_at = ? WHERE channel = ? AND id = ?", expiresAt, row.channel, row.id)
    .toArray()
}

/** Deletes the operations `where` matches with their steps and inputs, in one transaction, and answers how many. */
function deleteOperations(storage: DurableObjectStorage, where: string, ...params: ReadonlyArray<unknown>): number {
  return storage.transactionSync(() => {
    for (const table of ["_hera_operation_memos", "_hera_operation_input_chunks"]) {
      storage.sql
        .exec(
          `DELETE FROM ${table} WHERE (channel, op_id) IN (SELECT channel, id FROM _hera_operations WHERE ${where})`,
          ...params
        )
        .toArray()
    }
    return storage.sql.exec(`DELETE FROM _hera_operations WHERE ${where} RETURNING id`, ...params).toArray().length
  })
}

/** Deletes one channel's operations settled before `cutoffMs`. */
export const deleteSettledBefore = (storage: DurableObjectStorage, channel: string, cutoffMs: number): number =>
  deleteOperations(storage, "channel = ? AND status <> 'pending' AND updated_at < ?", channel, cutoffMs)

/** Deletes the completed operations whose retention window ended by `nowMs`. */
export const deleteExpired = (storage: DurableObjectStorage, nowMs: number): number =>
  deleteOperations(storage, "status = 'completed' AND expires_at <= ?", nowMs)
