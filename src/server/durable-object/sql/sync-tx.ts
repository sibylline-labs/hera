import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { HeraError } from "../../../core/errors/index.js"
import { type OrgId } from "../../../core/schema/index.js"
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
import type { HeraStateOutboxInput, HeraStateOutboxRecord } from "../outbox/state-types.js"
import type { HeraEnqueueOperation } from "../operations/types.js"
import { captureTxContext } from "./carried-context.js"
import type { HeraSqlCostMeter } from "./sql-cost.js"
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
  meter: HeraSqlCostMeter,
  op: "exec" | "query",
  sql: string,
  result: HeraSqlExecResult
): SyncEffect<HeraSqlExecResult> =>
  brandSyncEffect(Effect.as(meter.statement(op, sql, result), result))

export function execSqlSync(
  sqlStorage: SqlStorage,
  sql: string,
  params: ReadonlyArray<unknown> | undefined,
  meter: HeraSqlCostMeter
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
  params: ReadonlyArray<unknown> | undefined,
  rowSchema: Schema.Top | undefined,
  meter: HeraSqlCostMeter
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
  readonly stageState: (input: HeraStateOutboxInput) => SyncEffect<HeraStateOutboxRecord, HeraSqlError>
  readonly enqueueOperation: HeraEnqueueOperation
  /** Runs after a `transactWithOutbox` commit that staged at least one record, state or operation. */
  readonly onAfterOutboxCommit: () => void
  readonly storageInit: HeraStorageInitializer
  /** True once `purgeStorage()` passed `beforePurge`: every statement is refused from then. */
  readonly isPurged?: (() => boolean) | undefined
  /** The object's one meter: it samples every statement and frame. */
  readonly meter: HeraSqlCostMeter
}): HeraKeyedSqlClient<string> {
  const { storageInit, meter } = options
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
  // Records, states and operations staged so far; a frame that did not raise it has nothing to arm for.
  let staged = 0
  const counted = <A, E>(
    operation: string,
    write: () => SyncEffect<A, E>,
    wrote: (record: A) => boolean = () => true
  ): SyncEffect<A, E | HeraSqlError> =>
    SyncTx.flatMap(
      SyncTx.flatMap(unpurged(operation), () => ensureStorage(operation)),
      () =>
        SyncTx.map(write(), (record) => {
          if (wrote(record)) staged += 1
          return record
        })
    )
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
      counted("enqueueOutbox", () => options.enqueueOutbox(event))) as HeraEnqueueOutbox<string>,
    stageState: (input) => counted("stageState", () => options.stageState(input)),
    enqueueOperation: (input) =>
      counted("enqueueOperation", () => options.enqueueOperation(input), (operation) => operation.created),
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
        const closeFrame = meter.openFrame()
        const stagedBefore = staged
        // The transaction rolls back on a throw, so its signal is caught here, around the frame.
        // @effect-diagnostics-next-line tryCatchInEffectGen:off
        try {
          options.storage.transactionSync(() => {
            // Read inside the transaction: no event between a caller's check and the write slips past.
            if (isPurged()) throw purgedError(operation)
            storageInit.ensureInline()
            const eff = resolveSyncTxEffect<A, E>(input, txHandle)
            // hera-allow: raw-effect-run
            const exit = Effect.runSyncExitWith(carried)(eff)
            if (exit._tag === "Failure") {
              throw new SyncTxRollbackSignal(exit.cause)
            }
            committedValue = exit.value
          })
        } catch (err) {
          staged = stagedBefore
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
        if (armOutboxAlarmOnCommit && staged > stagedBefore) {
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
