import * as Effect from "effect/Effect"
import { runDueRows } from "../run-due.js"
import { wrapSqlError } from "../sql/storage-adapter.js"
import { SyncTx } from "../sql/sync-effect.js"
import { HeraSqlError, type SyncEffect } from "../types.js"
import { type AttemptDeps, runAttempt } from "./attempt.js"
import { canonicalJson } from "./canonical-json.js"
import { decodeStored } from "./codec.js"
import { isSameInput, toOperationInput } from "./input.js"
import { renewOnWake, toDeployVersion } from "./renewal.js"
import { deleteExpired, deleteSettledBefore, restartRetention } from "./retention.js"
import { DEFAULT_OPERATION_CHANNEL } from "./schema.js"
import { insertOperation, readDueOperations, readOperation, toHandle } from "./store.js"
import {
  type HeraOperationDefinition,
  type HeraEnqueueOperation,
  HeraOperationConflictError,
  HeraOperationError,
  type HeraOperationResult,
  type HeraOperations,
} from "./types.js"

export interface OperationsDeps extends AttemptDeps {
  /** How many due operations a pass runs at a time. */
  readonly concurrency: number
  /** How many due operations one pass takes; the rest are due at once in the next. */
  readonly batchSize: number
}

/** The durable operations of one object instance. Every read answers empty on an uninitialised object. */
export interface OperationsRuntime {
  readonly operations: HeraOperations
  /** Writes inside the caller's transaction, on storage the caller initialised. */
  readonly enqueue: HeraEnqueueOperation
  /** One pass over the operations due at `nowMs`, then the expired ones; a storage failure is its only failure. */
  readonly runDue: (nowMs: number) => Effect.Effect<void, HeraSqlError, never>
}

function requireName(field: "channel" | "id", value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HeraOperationError({ operation: "enqueueOperation", reason: `The ${field} must be a non-empty string` })
  }
  return value
}

/** Built once per instance, as the object wakes: operations another deploy version left exhausted are renewed here. */
export function createOperations(options: OperationsDeps): OperationsRuntime {
  const deps: OperationsDeps = { ...options, deployVersion: toDeployVersion(options.deployVersion) }
  const { sql } = deps.storage

  const definitionOf = (operation: string, op: string): HeraOperationDefinition<any, any> => {
    const definition = Object.hasOwn(deps.registry, op) ? deps.registry[op] : undefined
    if (definition === undefined) {
      throw new HeraOperationError({ operation, reason: "No handler is registered for this operation" })
    }
    return definition
  }

  const enqueue: HeraEnqueueOperation = (input) =>
    SyncTx.try({
      try: () => {
        const channel = requireName("channel", input.channel ?? DEFAULT_OPERATION_CHANNEL)
        const id = requireName("id", input.id)
        const { op } = input
        const definition = definitionOf("enqueueOperation", op)
        const text = canonicalJson(input.payload)
        decodeStored("enqueueOperation", "The payload", definition.payload, text)
        const payload = toOperationInput(text)
        const existing = readOperation(sql, channel, id)
        if (existing === null) {
          const row = { channel, id, op, input: payload, deployVersion: deps.deployVersion }
          // Its own savepoint: a caller may catch the failure and commit, and the input must not outlive its row.
          return toHandle(deps.storage.transactionSync(() => insertOperation(sql, row, deps.now())), true)
        }
        if (existing.op !== op || !isSameInput(existing, payload)) {
          throw new HeraOperationConflictError({ channel, id, op, conflict: existing.op === op ? "payload" : "op" })
        }
        restartRetention(sql, existing, deps.now(), definition.retentionMs)
        return toHandle(existing, false)
      },
      catch: (err) =>
        HeraOperationError.is(err) || HeraOperationConflictError.is(err)
          ? err
          : wrapSqlError("enqueueOperation", "Operation write failed")(err),
    })

  const getOperationResult = (
    op: string,
    id: string,
    channel: string = DEFAULT_OPERATION_CHANNEL
  ): HeraOperationResult => {
    const row = deps.isInitialized() ? readOperation(sql, channel, id) : null
    if (row === null || row.op !== op) {
      return { status: "not_found" }
    }
    switch (row.status) {
      case "pending":
        return {
          status: "pending",
          attempt: row.attempt,
          nextAttemptAt: row.nextAttemptAt ?? deps.now(),
          lastError: row.lastError,
        }
      case "failed":
        return { status: "failed", error: row.lastError ?? "" }
      case "completed": {
        const { result } = definitionOf("getOperationResult", op)
        return {
          status: "completed",
          result: decodeStored("getOperationResult", "The stored result", result, row.resultJson ?? "null"),
        }
      }
    }
  }

  const purgeOperationsBefore = (
    cutoffMs: number,
    channel: string = DEFAULT_OPERATION_CHANNEL
  ): SyncEffect<number, HeraSqlError> =>
    SyncTx.try({
      try: () => {
        if (!Number.isFinite(cutoffMs)) {
          throw new HeraSqlError({ operation: "purgeOperationsBefore", reason: "The cutoff must be a finite number" })
        }
        return deps.isInitialized() ? deleteSettledBefore(deps.storage, channel, cutoffMs) : 0
      },
      catch: wrapSqlError("purgeOperationsBefore", "Failed to purge operations"),
    })

  const expire = (nowMs: number): Effect.Effect<void, HeraSqlError> =>
    Effect.try({
      try: () => {
        if (deps.isInitialized()) deleteExpired(deps.storage, nowMs)
      },
      catch: wrapSqlError("operations.expire", "Operation storage failed"),
    })

  renewOnWake(deps)

  return {
    operations: { getOperationResult, purgeOperationsBefore } as HeraOperations,
    enqueue,
    runDue: (nowMs) =>
      Effect.suspend(() =>
        deps.isInitialized()
          ? Effect.flatMap(
              Effect.try({
                try: () => readDueOperations(sql, nowMs, deps.batchSize),
                catch: wrapSqlError("operations.run", "Operation storage failed"),
              }),
              (due) => runDueRows({ ...deps, due, run: (row) => runAttempt(deps, row) })
            ).pipe(Effect.andThen(expire(nowMs)))
          : Effect.void
      ),
  }
}
