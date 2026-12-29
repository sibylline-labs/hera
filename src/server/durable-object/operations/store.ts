import type { HeraOperationHandle, HeraOperationStatus } from "./types.js"

const COLUMNS =
  "channel, id, op_name, payload_json, generation, attempt, status, next_attempt_at, result_json, last_error"

/** One stored operation. */
export interface OperationRow {
  readonly channel: string
  readonly id: string
  readonly op: string
  readonly payloadJson: string
  readonly generation: number
  readonly attempt: number
  readonly status: HeraOperationStatus
  /** When a pending operation is next due: its backoff, or its running attempt's lease. */
  readonly nextAttemptAt: number | null
  readonly resultJson: string | null
  readonly lastError: string | null
}

function rows(sql: SqlStorage, query: string, ...params: ReadonlyArray<unknown>) {
  return sql.exec(query, ...params).toArray() as Array<Record<string, unknown>>
}

function toOperationRow(row: Record<string, unknown>): OperationRow {
  return {
    channel: String(row.channel),
    id: String(row.id),
    op: String(row.op_name),
    payloadJson: String(row.payload_json),
    generation: Number(row.generation),
    attempt: Number(row.attempt),
    status: row.status as HeraOperationStatus,
    nextAttemptAt: typeof row.next_attempt_at === "number" ? row.next_attempt_at : null,
    resultJson: typeof row.result_json === "string" ? row.result_json : null,
    lastError: typeof row.last_error === "string" ? row.last_error : null,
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
function takeGeneration(sql: SqlStorage): number {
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
  input: Pick<OperationRow, "channel" | "id" | "op" | "payloadJson">,
  nowMs: number
): OperationRow {
  const [row] = rows(
    sql,
    `INSERT INTO _hera_operations
       (channel, id, op_name, payload_json, generation, attempt, status, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?) RETURNING ${COLUMNS}`,
    input.channel,
    input.id,
    input.op,
    input.payloadJson,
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

/** When an operation is next due, or `null` when none is pending. */
export function readNextOperationAt(sql: SqlStorage): number | null {
  const at = rows(sql, "SELECT min(next_attempt_at) AS at FROM _hera_operations WHERE status = 'pending'")[0]?.at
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
  | { readonly status: "completed"; readonly resultJson: string }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "pending"; readonly reason: string; readonly nextAttemptAt: number }

/**
 * Settles an attempt, and deletes the operation's memos when it is over, in one transaction.
 * Answers false, having written nothing, when the attempt is no longer the current one.
 */
export function settleAttempt(
  storage: DurableObjectStorage,
  claimed: OperationRow,
  settlement: AttemptSettlement,
  nowMs: number
): boolean {
  return storage.transactionSync(() => {
    const matched = rows(
      storage.sql,
      `UPDATE _hera_operations SET status = ?, next_attempt_at = ?, result_json = ?, last_error = ?, updated_at = ?
       WHERE ${CURRENT_ATTEMPT} RETURNING id`,
      settlement.status,
      settlement.status === "pending" ? settlement.nextAttemptAt : null,
      settlement.status === "completed" ? settlement.resultJson : null,
      settlement.status === "completed" ? null : settlement.reason,
      nowMs,
      ...currentAttemptParams(claimed)
    )
    if (matched.length > 0 && settlement.status !== "pending") {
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

/** Deletes one channel's operations settled before `cutoffMs`. Settling already deleted their memos. */
export function deleteSettledBefore(sql: SqlStorage, channel: string, cutoffMs: number): number {
  return rows(
    sql,
    "DELETE FROM _hera_operations WHERE channel = ? AND status <> 'pending' AND updated_at < ? RETURNING id",
    channel,
    cutoffMs
  ).length
}
