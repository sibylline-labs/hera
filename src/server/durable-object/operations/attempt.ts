import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import { runCallback } from "../../../core/fn/callback-result.js"
import { computeOutboxBackoffMs, DEFAULT_ALARM_HANDOFF_MS } from "../outbox/schema.js"
import { summarizeRedactedReason, wrapSqlError } from "../sql/storage-adapter.js"
import type { HeraSqlError } from "../types.js"
import { decodeStored, encodeForStorage } from "./codec.js"
import { readInput } from "./input.js"
import { createMemoize } from "./memo.js"
import { logRenewed, renewExhausted, type RenewalDeps } from "./renewal.js"
import { expiryAt } from "./retention.js"
import { DEFAULT_OPERATION_ATTEMPT_TIMEOUT_MS, DEFAULT_OPERATION_MAX_ATTEMPTS } from "./schema.js"
import { type AttemptSettlement, claimAttempt, type OperationRow, settleAttempt } from "./store.js"
import {
  type HeraOperationDefinition,
  HeraOperationError,
  HeraOperationFatalError,
  type HeraOperationRegistry,
} from "./types.js"

export interface AttemptDeps extends RenewalDeps {
  readonly registry: HeraOperationRegistry
  readonly self: () => unknown
}

class AttemptTimeout extends Error {}

const atLeastOne = (value: number | undefined, fallback: number): number =>
  value === undefined || !Number.isFinite(value) ? fallback : Math.max(1, Math.floor(value))

function reasonOf(err: unknown): string {
  const own = HeraOperationError.is(err) || HeraOperationFatalError.is(err) ? err.reason : err
  return summarizeRedactedReason(own, "The operation's attempt failed")
}

const storageStep = <A>(operation: string, thunk: () => A): Effect.Effect<A, HeraSqlError> =>
  Effect.try({ try: thunk, catch: wrapSqlError(operation, "Operation storage failed") })

/** Runs the handler to its result as JSON, or fails with what it threw or `AttemptTimeout`. */
function runHandler(
  deps: AttemptDeps,
  definition: HeraOperationDefinition<any, any>,
  attempt: OperationRow,
  timeoutMs: number
): Effect.Effect<string, unknown, never> {
  const controller = new AbortController()
  const { signal } = controller
  const { channel, generation, id } = attempt
  const memoize = createMemoize({ ...deps, sql: deps.storage.sql, attempt, signal })
  const work = runCallback<unknown>(() =>
    definition.run(
      decodeStored("run", "The stored payload", definition.payload, readInput(deps.storage.sql, attempt)),
      { channel, id, generation, attempt: attempt.attempt, signal, memoize },
      deps.self()
    )
  ).pipe(
    Effect.flatMap((value) =>
      Effect.try({ try: () => encodeForStorage("The result", definition.result, value), catch: (err) => err })
    )
  )
  const timeout = Effect.sleep(timeoutMs).pipe(
    Effect.andThen(Effect.sync(() => controller.abort())),
    Effect.andThen(Effect.fail(new AttemptTimeout(`The attempt timed out after ${timeoutMs} ms`)))
  )
  return Effect.raceFirst(work, timeout)
}

/**
 * Runs one attempt of a due operation.
 *
 * Invariants:
 *  - The attempt is claimed, and leased for its timeout, before the handler runs. One lost with its
 *    instance comes back when the lease ends, and an operation whose last attempt was lost settles
 *    `failed` without another run.
 *  - An operation settled `failed` only because its budget ran out is renewed at once when that budget
 *    began under an earlier deploy version: the wake that would have renewed it has passed.
 *  - Every write is fenced on the generation and attempt that were claimed, so an attempt that
 *    finishes after a newer one started changes nothing.
 *  - A failing handler never escapes; a storage failure does, to the alarm's recovery arm.
 *  - A purge (`deleteAll`) during the handler ends the attempt with nothing written.
 */
export function runAttempt(deps: AttemptDeps, due: OperationRow): Effect.Effect<void, HeraSqlError, never> {
  const definition = Object.hasOwn(deps.registry, due.op) ? deps.registry[due.op] : undefined
  const maxAttempts = atLeastOne(definition?.maxAttempts, DEFAULT_OPERATION_MAX_ATTEMPTS)
  const timeoutMs = Math.min(
    atLeastOne(definition?.attemptTimeoutMs, DEFAULT_OPERATION_ATTEMPT_TIMEOUT_MS),
    DEFAULT_ALARM_HANDOFF_MS
  )

  const settle = (attempt: OperationRow, settlement: AttemptSettlement) =>
    Effect.gen(function* () {
      const renewed = yield* storageStep("operations.settle", () => {
        if (!deps.isInitialized() || !settleAttempt(deps.storage, attempt, settlement, deps.now())) return null
        return settlement.status === "failed" && settlement.exhausted ? renewExhausted(deps) : []
      })
      if (renewed === null || settlement.status === "completed") return
      yield* logRenewed(deps, renewed)
      if (renewed.some(({ channel, id }) => channel === attempt.channel && id === attempt.id)) return
      const fields = {
        ...deps.logFields,
        channel: attempt.channel,
        operationId: attempt.id,
        op: attempt.op,
        attempt: attempt.attempt,
        reason: settlement.reason,
      }
      if (settlement.status === "failed") {
        yield* deps.logger.error("hera.operations.failed", fields)
      } else {
        yield* deps.logger.warn("hera.operations.retrying", { ...fields, nextAttemptAt: settlement.nextAttemptAt })
      }
    })

  const failed = (reason: string, spent: boolean): AttemptSettlement => ({
    status: "failed",
    reason,
    exhausted: spent && deps.deployVersion !== undefined,
  })

  const afterFailure = (attempt: OperationRow, err: unknown): AttemptSettlement => {
    const reason = reasonOf(err)
    const retryable =
      err instanceof AttemptTimeout || (!HeraOperationFatalError.is(err) && (definition?.isRetryable?.(err) ?? true))
    return retryable && attempt.attempt < maxAttempts
      ? {
          status: "pending",
          reason,
          nextAttemptAt: deps.now() + computeOutboxBackoffMs(attempt.attempt, definition?.backoff),
        }
      : failed(reason, retryable)
  }

  return Effect.gen(function* () {
    if (due.attempt >= maxAttempts) {
      return yield* settle(due, failed(due.lastError ?? "The last attempt did not finish", true))
    }
    const attempt = yield* storageStep("operations.claim", () => {
      if (!deps.isInitialized()) return null
      const nowMs = deps.now()
      return claimAttempt(deps.storage.sql, due, nowMs, nowMs + timeoutMs)
    })
    if (attempt === null) return
    const exit = yield* Effect.exit(
      definition === undefined
        ? Effect.fail(new HeraOperationError({ operation: "run", reason: "No handler is registered for this operation" }))
        : runHandler(deps, definition, attempt, timeoutMs)
    )
    yield* settle(
      attempt,
      exit._tag === "Success"
        ? { status: "completed", resultJson: exit.value, expiresAt: expiryAt(deps.now(), definition?.retentionMs) }
        : afterFailure(attempt, Cause.squash(exit.cause))
    )
  })
}
