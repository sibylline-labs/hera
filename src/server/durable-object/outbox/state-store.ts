import * as Effect from "effect/Effect"
import type { RequestId } from "../../../core/schema/index.js"
import { wrapSqlError } from "../sql/storage-adapter.js"
import { brandSyncEffect, SyncTx } from "../sql/sync-tx.js"
import { HeraSqlError, type SyncEffect } from "../types.js"
import { computeOutboxBackoffMs } from "./schema.js"
import type { HeraStateOutboxInput, HeraStateOutboxRecord } from "./state-types.js"
import { readFiberOrigin } from "./store.js"
import type { HeraOutboxBackoffOptions } from "./types.js"

export const DEFAULT_STATE_CHANNEL = "default"

const COLUMNS =
  "channel, key, version, payload_json, request_id, traceparent, attempts, next_attempt_at, last_error, updated_at"

interface StateRow {
  readonly channel: string
  readonly key: string
  readonly version: number
  readonly payload_json: string
  readonly request_id: string | null
  readonly traceparent: string | null
  readonly attempts: number
  readonly next_attempt_at: number
  readonly last_error: string | null
  readonly updated_at: number
}

function rows<Row = StateRow>(sql: SqlStorage, query: string, ...params: ReadonlyArray<unknown>): Array<Row> {
  return sql.exec(query, ...params).toArray() as unknown as Array<Row>
}

export function coerceStateRow(row: StateRow): HeraStateOutboxRecord {
  return {
    channel: String(row.channel),
    key: String(row.key),
    version: Number(row.version),
    payload: JSON.parse(String(row.payload_json)),
    payloadJson: String(row.payload_json),
    requestId: row.request_id === null ? null : String(row.request_id),
    ...(typeof row.traceparent === "string" ? { traceparent: row.traceparent } : {}),
    attempts: Number(row.attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    lastError: row.last_error === null ? null : String(row.last_error),
    updatedAt: Number(row.updated_at),
  }
}

/** Takes the object's next version; the caller's transaction gives it back on a rollback. */
function takeStateVersion(sql: SqlStorage): number {
  const [row] = rows<{ readonly seq: number }>(
    sql,
    `INSERT INTO _hera_state_outbox_seq (id, seq) VALUES (1, 1)
     ON CONFLICT(id) DO UPDATE SET seq = seq + 1 RETURNING seq`
  )
  if (row === undefined) {
    throw new Error("The state outbox version upsert returned no row")
  }
  return Number(row.seq)
}

function requireName(field: "channel" | "key", value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HeraSqlError({ operation: "stageState", reason: `State outbox ${field} must be a non-empty string` })
  }
  return value
}

/**
 * Writes the latest state of `(channel, key)` over any pending one, under a new version with no
 * failed attempts. The version comes from the odometer row, not the pending row, so it keeps growing
 * after an acknowledgement deletes that row, and a receiver may refuse any version it does not exceed.
 */
export function stageStateRecord(options: {
  readonly storage: DurableObjectStorage
  readonly now: () => number
  readonly getActiveRequestId: () => RequestId | undefined
  readonly input: HeraStateOutboxInput
}): SyncEffect<HeraStateOutboxRecord, HeraSqlError> {
  const { input, storage } = options
  return brandSyncEffect(
    Effect.flatMap(readFiberOrigin, (origin) =>
      SyncTx.try({
        try: () => {
          const channel = requireName("channel", input.channel ?? DEFAULT_STATE_CHANNEL)
          const key = requireName("key", input.key)
          // `stringify` answers `undefined` for a function or a symbol, which the column refuses.
          const payloadJson = JSON.stringify(input.payload ?? null) ?? "null"
          const nowMs = options.now()
          const explicit = input.availableAt !== undefined && Number.isFinite(input.availableAt)
          const [row] = rows(
            storage.sql,
            `INSERT INTO _hera_state_outbox (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)
             ON CONFLICT(channel, key) DO UPDATE SET
               version = excluded.version,
               payload_json = excluded.payload_json,
               request_id = excluded.request_id,
               traceparent = excluded.traceparent,
               attempts = 0,
               next_attempt_at = CASE WHEN ? THEN excluded.next_attempt_at
                 ELSE min(_hera_state_outbox.next_attempt_at, excluded.next_attempt_at) END,
               last_error = NULL,
               updated_at = excluded.updated_at
             RETURNING ${COLUMNS}`,
            channel,
            key,
            takeStateVersion(storage.sql),
            payloadJson,
            options.getActiveRequestId() ?? origin.requestId ?? null,
            origin.traceparent ?? null,
            explicit ? Math.round(input.availableAt as number) : nowMs,
            nowMs,
            explicit ? 1 : 0
          )
          if (row === undefined) {
            throw new Error("The state outbox upsert returned no row")
          }
          return coerceStateRow(row)
        },
        catch: wrapSqlError("stageState", "State outbox write failed"),
      })
    )
  )
}

/** Every pending state, oldest version first. */
export function readPendingStateRecords(sql: SqlStorage): ReadonlyArray<HeraStateOutboxRecord> {
  return rows(sql, `SELECT ${COLUMNS} FROM _hera_state_outbox ORDER BY version ASC`).map(coerceStateRow)
}

/** The states due at `nowMs`, longest due first. A backed-off key holds back no other key. */
export function readDueStateBatch(
  sql: SqlStorage,
  nowMs: number,
  limit: number
): ReadonlyArray<HeraStateOutboxRecord> {
  return rows(
    sql,
    `SELECT ${COLUMNS} FROM _hera_state_outbox WHERE next_attempt_at <= ?
     ORDER BY next_attempt_at ASC, version ASC LIMIT ?`,
    nowMs,
    limit
  ).map(coerceStateRow)
}

/** When the state outbox can next send, or `null` when nothing is pending. */
export function readNextStateOutboxRetryAt(sql: SqlStorage): number | null {
  const [row] = rows<{ readonly at: number | null }>(sql, "SELECT min(next_attempt_at) AS at FROM _hera_state_outbox")
  return typeof row?.at === "number" && Number.isFinite(row.at) ? row.at : null
}

export function countPendingStates(sql: SqlStorage): number {
  return Number(rows<{ readonly n: number }>(sql, "SELECT count(*) AS n FROM _hera_state_outbox")[0]?.n ?? 0)
}

/** One sent state the sink failed, with its redacted reason. */
export interface StateAttemptFailure {
  readonly record: HeraStateOutboxRecord
  readonly reason: string
}

/**
 * Settles one delivery in one transaction. Both halves are fenced on the version that was sent: a
 * state staged while the sink awaited is neither deleted by the older version's acknowledgement nor
 * delayed by its failure. A failure only ever updates its row. `attempts` counts from what is stored.
 * Answers how many rows it deleted and the failed records as stored.
 */
export function settleStateBatch(options: {
  readonly storage: DurableObjectStorage
  readonly delivered: ReadonlyArray<HeraStateOutboxRecord>
  readonly failures: ReadonlyArray<StateAttemptFailure>
  /** The clock at settlement, which each backoff counts from. */
  readonly nowMs: number
  readonly backoff: HeraOutboxBackoffOptions
}): { readonly acknowledged: number; readonly failed: ReadonlyArray<HeraStateOutboxRecord> } {
  const { sql } = options.storage
  const fence = "WHERE channel = ? AND key = ? AND version = ?"
  return options.storage.transactionSync(() => {
    let acknowledged = 0
    for (const { channel, key, version } of options.delivered) {
      acknowledged += rows(sql, `DELETE FROM _hera_state_outbox ${fence} RETURNING version`, channel, key, version).length
    }
    const failed: Array<HeraStateOutboxRecord> = []
    for (const { record, reason } of options.failures) {
      const at = [record.channel, record.key, record.version] as const
      const [stored] = rows<{ readonly attempts: number }>(sql, `SELECT attempts FROM _hera_state_outbox ${fence}`, ...at)
      if (stored === undefined) continue
      const attempts = Number(stored.attempts) + 1
      const [row] = rows(
        sql,
        `UPDATE _hera_state_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? ${fence} RETURNING ${COLUMNS}`,
        attempts,
        options.nowMs + computeOutboxBackoffMs(attempts, options.backoff),
        reason,
        ...at
      )
      if (row !== undefined) failed.push(coerceStateRow(row))
    }
    return { acknowledged, failed }
  })
}
