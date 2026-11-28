import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { HeraError } from "../../../core/errors/index.js"
import { type OrgId } from "../../../core/schema/index.js"
import type { HeraLogger } from "../../../core/logger/index.js"
import {
  type HeraEnqueueOutbox,
  type HeraKeyedSqlClient,
  type HeraKeyedSyncTx,
  type HeraOutboxRecord,
  HeraSqlError,
  type HeraSqlExecResult,
  type SyncEffect,
  SyncTxAsyncViolationError,
} from "../types.js"
import type { HeraStorageInitializer } from "../migrations/lazy-init.js"
import type { AnyOutboxEventInput, HeraOrderedOutboxRecord } from "../outbox/types.js"
import { captureTxContext } from "./carried-context.js"
import { createSqlCostMeter, type HeraSqlCostMeter, type HeraSqlCostOptions } from "./sql-cost.js"
import {
  decodeSqlRows,
  isAsyncFiberCause,
  readSqlCursor,
  summarizeRedactedReason,
  wrapSqlError,
} from "./storage-adapter.js"
import { brandSyncEffect, SyncTx } from "./sync-effect.js"

export { brandSyncEffect, SyncTx }

class SyncTxRollbackSignal {
  readonly cause: Cause.Cause<unknown>
  constructor(cause: Cause.Cause<unknown>) {
    this.cause = cause
  }
}

/** Meters the drained statement on `meter` (SQL text and counts only, never `params`). */
const metered = (
  meter: HeraSqlCostMeter | undefined,
  op: "exec" | "query",
  sql: string,
  result: HeraSqlExecResult
): SyncEffect<HeraSqlExecResult> =>
  meter === undefined ? SyncTx.succeed(result) : brandSyncEffect(Effect.as(meter.statement(op, sql, result), result))

export function execSqlSync(
  sqlStorage: SqlStorage,
  sql: string,
  params?: ReadonlyArray<unknown>,
  meter?: HeraSqlCostMeter
): SyncEffect<HeraSqlExecResult, HeraSqlError> {
  const read = SyncTx.try({
    try: () => readSqlCursor(sqlStorage, sql, params),
    catch: wrapSqlError("exec", "SQL exec failed"),
  })
  return SyncTx.flatMap(read, (result) => metered(meter, "exec", sql, result))
}

export function querySqlSync<Row = Record<string, unknown>>(
  sqlStorage: SqlStorage,
  sql: string,
  params?: ReadonlyArray<unknown>,
  rowSchema?: Schema.Top,
  meter?: HeraSqlCostMeter
): SyncEffect<ReadonlyArray<Row>, HeraSqlError> {
  const read = SyncTx.try({
    try: () => readSqlCursor(sqlStorage, sql, params),
    catch: wrapSqlError("query", "SQL query failed"),
  })
  return SyncTx.flatMap(read, (result) =>
    SyncTx.flatMap(metered(meter, "query", sql, result), ({ rows }) =>
      SyncTx.try({
        try: () => decodeSqlRows<Row>(rows, rowSchema),
        catch: wrapSqlError("query.decode", "SQL query failed", "SQL query row failed schema validation"),
      })
    )
  )
}

function resolveSyncTxEffect<A, E>(
  input: unknown,
  txHandle: HeraKeyedSyncTx
): Effect.Effect<A, E, never> {
  if (typeof input === "function") {
    const fnResult = (input as (tx: HeraKeyedSyncTx) => unknown)(txHandle)
    if (
      typeof fnResult === "object" &&
      fnResult !== null &&
      "next" in fnResult &&
      typeof (fnResult as Generator).next === "function"
    ) {
      return Effect.gen(
        () => fnResult as Generator<any, A, never>
      ) as Effect.Effect<A, E, never>
    }
    return fnResult as Effect.Effect<A, E, never>
  }
  return input as Effect.Effect<A, E, never>
}

/**
 * Builds a Durable Object's `db`. With an `orgId` (a tenant DO) the client and its tx handle carry
 * it, the `HeraSqlClient` shape; without one (a keyed DO) they do not.
 */
export function createHeraSqlClient(options: {
  readonly orgId?: OrgId | undefined
  readonly storage: DurableObjectStorage
  readonly enqueueOutbox: (
    event: AnyOutboxEventInput
  ) => SyncEffect<HeraOutboxRecord<string> | HeraOrderedOutboxRecord<string>, HeraSqlError>
  readonly onAfterOutboxCommit: () => void
  readonly storageInit: HeraStorageInitializer
  /** True once `purgeStorage()` passed `beforePurge`: every statement is refused from then. */
  readonly isPurged?: (() => boolean) | undefined
  /** With a logger, every statement and frame is metered and a hot one writes `hera.sql_hot_query`. */
  readonly logger?: HeraLogger | undefined
  readonly sqlCost?: HeraSqlCostOptions | undefined
}): HeraKeyedSqlClient<string> {
  const { storageInit } = options
  const meter = options.logger === undefined ? undefined : createSqlCostMeter(options.logger, options.sqlCost)
  const isPurged = options.isPurged ?? (() => false)
  const purgedError = (operation: string) => new HeraSqlError({ operation, reason: "Storage was purged; refusing the statement" })
  const unpurged = (operation: string): SyncEffect<void, HeraSqlError> =>
    SyncTx.flatMap(SyncTx.sync(isPurged), (purged): SyncEffect<void, HeraSqlError> =>
      purged ? SyncTx.fail(purgedError(operation)) : SyncTx.succeed(undefined)
    )
  const ensureStorage = (operation: string): SyncEffect<void, HeraSqlError> =>
    SyncTx.try({
      try: () => storageInit.ensure(),
      catch: wrapSqlError(operation, "Storage initialisation failed"),
    })
  const identity = options.orgId === undefined ? {} : { orgId: options.orgId }
  const txHandle: HeraKeyedSyncTx = {
    ...identity,
    exec: (sql, params) =>
      SyncTx.flatMap(
        SyncTx.flatMap(unpurged("exec"), () => ensureStorage("exec")),
        () => execSqlSync(options.storage.sql, sql, params, meter)
      ),
    query: ((
      sql: string,
      params?: ReadonlyArray<unknown>,
      rowSchema?: Schema.Top
    ) =>
      SyncTx.flatMap(unpurged("query"), () =>
        querySqlSync(options.storage.sql, sql, params, rowSchema, meter)
      )) as HeraKeyedSyncTx["query"],
    // One cast at the overload boundary: the ordered overload's record is the one carrying `seq`.
    enqueueOutbox: ((event: AnyOutboxEventInput) =>
      SyncTx.flatMap(
        SyncTx.flatMap(unpurged("enqueueOutbox"), () => ensureStorage("enqueueOutbox")),
        () => options.enqueueOutbox(event)
      )) as HeraEnqueueOutbox<string>,
    succeed: SyncTx.succeed,
    fail: SyncTx.fail,
    die: SyncTx.die,
    sync: SyncTx.sync,
    try: SyncTx.try,
    gen: SyncTx.gen,
  }

  const runTransactionFrame = <A, E>(
    operation: "transactSync" | "transactWithOutbox",
    input: unknown,
    armOutboxAlarmOnCommit: boolean
  ): SyncEffect<A, E | HeraSqlError | SyncTxAsyncViolationError> =>
    brandSyncEffect(
      Effect.gen(function* () {
        const carried = yield* captureTxContext // the detached body sees only this
        let committedValue!: A
        // Opened before the transaction and closed on both exits below, so the frame never strands.
        const closeFrame = meter?.openFrame() ?? (() => Effect.void)
        try {
          options.storage.transactionSync(() => {
            // Read inside the transaction: no event between a caller's check and the write slips past.
            if (isPurged()) throw purgedError(operation)
            storageInit.ensureInline()
            const eff = resolveSyncTxEffect<A, E>(input, txHandle)
            // hera-allow: raw-effect-run
            const exit = Effect.runSyncExit(Effect.provideContext(eff, carried))
            if (exit._tag === "Failure") {
              throw new SyncTxRollbackSignal(exit.cause)
            }
            committedValue = exit.value
          })
        } catch (err) {
          yield* closeFrame(operation)
          if (err instanceof SyncTxRollbackSignal) {
            if (isAsyncFiberCause(err.cause)) {
              return yield* new SyncTxAsyncViolationError({
                operation,
                reason:
                  "An asynchronous Effect (Effect.promise / Effect.sleep) was yielded inside a synchronous SQLite transaction; transaction rolled back",
              })
            }
            return yield* Effect.failCause(
              err.cause as Cause.Cause<E | HeraSqlError>
            )
          }
          if (
            HeraSqlError.is(err) ||
            SyncTxAsyncViolationError.is(err) ||
            HeraError.isAny(err)
          ) {
            return yield* Effect.fail(err as E | HeraSqlError)
          }
          return yield* new HeraSqlError({
            operation,
            reason: summarizeRedactedReason(
              err,
              "SQLite transaction rolled back"
            ),
          })
        }

        yield* closeFrame(operation)
        if (armOutboxAlarmOnCommit) {
          options.onAfterOutboxCommit()
        }
        return committedValue
      })
    )

  return {
    ...identity,
    exec: txHandle.exec,
    query: txHandle.query,
    enqueueOutbox: txHandle.enqueueOutbox,
    transactSync: ((input: unknown) =>
      runTransactionFrame(
        "transactSync",
        input,
        false
      )) as HeraKeyedSqlClient["transactSync"],
    transactWithOutbox: ((input: unknown) =>
      runTransactionFrame(
        "transactWithOutbox",
        input,
        true
      )) as HeraKeyedSqlClient["transactWithOutbox"],
    isInitialized: storageInit.isInitialized,
  }
}
