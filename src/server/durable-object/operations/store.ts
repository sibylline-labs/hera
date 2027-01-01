import { type OperationInput, writeInputChunks } from "./input.js"
import type { HeraOperationDrainStatus, HeraOperationHandle, HeraOperationStatus } from "./types.js"

export const COLUMNS =
  "channel, id, op_name, payload_json, payload_digest, generation, attempt, status, next_attempt_at, result_json, last_error, budget_version, expires_at, cancelled_at, drain_until"

/** One stored operation. */
export interface OperationRow {
  readonly channel: string
  readonly id: string
  readonly op: string
  /** The canonical JSON, or empty when `payloadDigest` names the chunks that hold it. */
  readonly payloadJson: string
  readonly payloadDigest: string | null
  readonly generation: number
  readonly attempt: number
  readonly status: HeraOperationStatus
  /** When a pending operation is next due: its backoff, or its running attempt's lease. */
  readonly nextAttemptAt: number | null
  readonly resultJson: string | null
  readonly lastError: string | null
  /** The deploy version the current retry budget began under. */
  readonly budgetVersion: string | null
  /** When a completed operation deletes itself; `null` keeps it. */
  readonly expiresAt: number | null
  /** When the operation was cancelled, or `null`. */
  readonly cancelledAt: number | null
  /** Strictly monotonic upper bound of timed-out or cancelled-in-flight attempt windows, or `null`. */
  readonly drainUntil: number | null
}

function rows(sql: SqlStorage, query: string, ...params: ReadonlyArray<unknown>) {
  return sql.exec(query, ...params).toArray() as Array<Record<string, unknown>>
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null)
const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null)

export function toOperationRow(row: Record<string, unknown>): OperationRow {
  return {
    channel: String(row.channel),
    id: String(row.id),
    op: String(row.op_name),
    payloadJson: String(row.payload_json),
    payloadDigest: textOrNull(row.payload_digest),
    generation: Number(row.generation),
    attempt: Number(row.attempt),
    status: row.status as HeraOperationStatus,
    nextAttemptAt: numberOrNull(row.next_attempt_at),
    resultJson: textOrNull(row.result_json),
    lastError: textOrNull(row.last_error),
    budgetVersion: textOrNull(row.budget_version),
    expiresAt: numberOrNull(row.expires_at),
    cancelledAt: numberOrNull(row.cancelled_at),
    drainUntil: numberOrNull(row.drain_until),
  }
}

export function toHandle(row: OperationRow, created: boolean): HeraOperationHandle {
  const { attempt, channel, generation, id, op, status } = row
  return { channel, id, op, generation, attempt, status, created }
}

export function readOperation(sql: SqlStorage, channel: string, id: string): OperationRow | null {
  const [row] = rows(sql, `SELECT ${COLUMNS} FROM _hera_operations WHERE channel = ? AND id = ?`, channel, id)
  return row === undefined ? null : toOperationRow(row)
}

/** Takes the object's next generation; the caller's transaction gives it back on a rollback. */
export function takeGeneration(sql: SqlStorage): number {
  const [row] = rows(
    sql,
    `INSERT INTO _hera_operations_seq (id, seq) VALUES (1, 1)
     ON CONFLICT(id) DO UPDATE SET seq = seq + 1 RETURNING seq`
  )
  if (row === undefined) {
    throw new Error("The operation generation upsert returned no row")
  }
  return Number(row.seq)
}

/**
 * Writes a pending operation, due now. Its generation comes from the odometer, not from the row, so
 * an id registered again after a purge never matches an attempt of the operation it replaced.
 */
export function insertOperation(
  sql: SqlStorage,
  operation: Pick<OperationRow, "channel" | "id" | "op"> & { readonly input: OperationInput; readonly deployVersion: string | undefined },
  nowMs: number
): OperationRow {
  const { channel, deployVersion, id, input, op } = operation
  if (input.split !== null) writeInputChunks(sql, channel, id, input.split.bytes)
  const [row] = rows(
    sql,
    `INSERT INTO _hera_operations
       (channel, id, op_name, payload_json, payload_digest, budget_version, generation, attempt, status, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?) RETURNING ${COLUMNS}`,
    channel,
    id,
    op,
    input.split === null ? input.text : "",
    input.split?.digest ?? null,
    deployVersion ?? null,
    takeGeneration(sql),
    nowMs,
    nowMs,
    nowMs
  )
  if (row === undefined) {
    throw new Error("The operation insert returned no row")
  }
  return toOperationRow(row)
}

/** The operations due at `nowMs`, longest due first. */
export function readDueOperations(sql: SqlStorage, nowMs: number, limit: number): ReadonlyArray<OperationRow> {
  return rows(
    sql,
    `SELECT ${COLUMNS} FROM _hera_operations WHERE status = 'pending' AND next_attempt_at <= ?
     ORDER BY next_attempt_at ASC, generation ASC LIMIT ?`,
    nowMs,
    limit
  ).map(toOperationRow)
}

/** When a pending operation is next due or a completed one expires, whichever is first; `null` when neither is to come. */
export function readNextOperationAt(sql: SqlStorage, afterMs = -Infinity): number | null {
  const after = Math.max(afterMs, Number.MIN_SAFE_INTEGER)
  const at = rows(
    sql,
    `SELECT min(at) AS at FROM (
       SELECT min(next_attempt_at) AS at FROM _hera_operations WHERE status = 'pending' AND next_attempt_at > ?
       UNION ALL SELECT min(expires_at) FROM _hera_operations WHERE expires_at IS NOT NULL AND expires_at > ?)`,
    after,
    after
  )[0]?.at
  return typeof at === "number" && Number.isFinite(at) ? at : null
}

/** Matches a row only while the attempt that read it is still the operation's current one. */
export const CURRENT_ATTEMPT = "channel = ? AND id = ? AND generation = ? AND attempt = ? AND status = 'pending'"

export function currentAttemptParams(row: OperationRow): ReadonlyArray<unknown> {
  return [row.channel, row.id, row.generation, row.attempt]
}

/** Starts the next attempt under a lease until `leaseUntil`; `null` when another pass took it first. */
export function claimAttempt(sql: SqlStorage, due: OperationRow, nowMs: number, leaseUntil: number): OperationRow | null {
  const [row] = rows(
    sql,
    `UPDATE _hera_operations SET attempt = attempt + 1, next_attempt_at = ?, updated_at = ?
     WHERE ${CURRENT_ATTEMPT} AND next_attempt_at <= ? RETURNING ${COLUMNS}`,
    leaseUntil,
    nowMs,
    ...currentAttemptParams(due),
    nowMs
  )
  return row === undefined ? null : toOperationRow(row)
}

/** How an attempt ended. `pending` is a failure with another attempt to come. */
export type AttemptSettlement =
  | { readonly status: "completed"; readonly resultJson: string; readonly expiresAt: number | null }
  /** `exhausted`: only its retry budget ran out, so another deploy version may renew it. */
  | { readonly status: "failed"; readonly reason: string; readonly exhausted: boolean; readonly abandonedUntil?: number | undefined }
  | { readonly status: "pending"; readonly reason: string; readonly nextAttemptAt: number; readonly abandonedUntil?: number | undefined }

/**
 * Settles an attempt, and deletes the operation's memos unless a renewal may need them, in one transaction.
 * Answers false, having written nothing, when the attempt is no longer the current one.
 * `drain_until` is strictly monotonic: a clean later settlement never lowers an earlier timeout's drain window.
 */
export function settleAttempt(
  storage: DurableObjectStorage,
  claimed: OperationRow,
  settlement: AttemptSettlement,
  nowMs: number
): boolean {
  const exhausted = settlement.status === "failed" && settlement.exhausted
  const abandonedUntil = settlement.status === "completed" ? null : (settlement.abandonedUntil ?? null)
  return storage.transactionSync(() => {
    const matched = rows(
      storage.sql,
      `UPDATE _hera_operations SET status = ?, next_attempt_at = ?, result_json = ?, last_error = ?,
         exhausted = ?, expires_at = ?,
         drain_until = CASE WHEN ? IS NULL THEN drain_until ELSE MAX(COALESCE(drain_until, 0), ?) END,
         updated_at = ?
       WHERE ${CURRENT_ATTEMPT} RETURNING id`,
      settlement.status,
      settlement.status === "pending" ? settlement.nextAttemptAt : null,
      settlement.status === "completed" ? settlement.resultJson : null,
      settlement.status === "completed" ? null : settlement.reason,
      exhausted ? 1 : 0,
      settlement.status === "completed" ? settlement.expiresAt : null,
      abandonedUntil,
      abandonedUntil,
      nowMs,
      ...currentAttemptParams(claimed)
    )
    if (matched.length > 0 && settlement.status !== "pending" && !exhausted) {
      rows(
        storage.sql,
        "DELETE FROM _hera_operation_memos WHERE channel = ? AND op_id = ? AND generation = ?",
        claimed.channel,
        claimed.id,
        claimed.generation
      )
    }
    return matched.length > 0
  })
}

/** Monotonically raises `drain_until` when a timed-out attempt was already superseded before settling. */
export function raiseOperationDrainUntil(
  sql: SqlStorage,
  channel: string,
  id: string,
  generation: number,
  fenceUntil: number,
  nowMs: number
): void {
  rows(
    sql,
    `UPDATE _hera_operations
     SET drain_until = MAX(COALESCE(drain_until, 0), ?), updated_at = ?
     WHERE channel = ? AND id = ? AND generation = ?`,
    fenceUntil,
    nowMs,
    channel,
    id,
    generation
  )
}

/** Cancels a pending operation, clearing its memos and preserving any live attempt lease in `drain_until`. */
export function cancelOperationRow(storage: DurableObjectStorage, channel: string, id: string, nowMs: number): boolean {
  return storage.transactionSync(() => {
    const existing = readOperation(storage.sql, channel, id)
    if (existing === null || existing.status !== "pending") return false
    const liveLease =
      existing.attempt > 0 && existing.nextAttemptAt !== null && existing.nextAttemptAt > nowMs
        ? existing.nextAttemptAt
        : null
    const matched = rows(
      storage.sql,
      `UPDATE _hera_operations
       SET status = 'failed', next_attempt_at = NULL, last_error = 'Operation cancelled',
           exhausted = 0, cancelled_at = ?,
           drain_until = CASE WHEN ? IS NULL THEN drain_until ELSE MAX(COALESCE(drain_until, 0), ?) END,
           updated_at = ?
       WHERE channel = ? AND id = ? AND status = 'pending' RETURNING id`,
      nowMs,
      liveLease,
      liveLease,
      nowMs,
      channel,
      id
    )
    if (matched.length > 0) {
      rows(
        storage.sql,
        "DELETE FROM _hera_operation_memos WHERE channel = ? AND op_id = ? AND generation = ?",
        existing.channel,
        existing.id,
        existing.generation
      )
    }
    return matched.length > 0
  })
}

/** Whether `(channel, id)` of `op` is settled and past every abandoned/cancelled attempt lease at `nowMs`. */
export function readOperationDrainStatus(
  sql: SqlStorage,
  op: string,
  id: string,
  channel: string,
  nowMs: number
): HeraOperationDrainStatus {
  const row = readOperation(sql, channel, id)
  if (row === null || row.op !== op) return { drained: true }
  const abandoned = row.drainUntil !== null && row.drainUntil > nowMs ? row.drainUntil : 0
  if (row.status === "pending") {
    const pendingUntil = Math.max(row.nextAttemptAt ?? nowMs, nowMs)
    return { drained: false, waitUntilMs: Math.max(pendingUntil, abandoned) }
  }
  return abandoned > 0 ? { drained: false, waitUntilMs: abandoned } : { drained: true }
}
