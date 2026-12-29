import * as Effect from "effect/Effect"
import { wrapSqlError } from "../sql/storage-adapter.js"
import { decodeStored, encodeForStorage } from "./codec.js"
import { CURRENT_ATTEMPT, currentAttemptParams, type OperationRow } from "./store.js"
import { type HeraOperationContext, HeraOperationError, HeraOperationFatalError } from "./types.js"

const OPERATION = "memoize"

/**
 * One attempt's `memoize`. Both when a step starts and when its value is written, the attempt must be
 * the operation's current one and its signal not aborted: an attempt that timed out stays the current
 * one until the next is claimed. So a late attempt neither starts another step nor changes what the
 * attempt after it reads.
 */
export function createMemoize(deps: {
  readonly sql: SqlStorage
  readonly attempt: OperationRow
  readonly signal: AbortSignal
  readonly now: () => number
  /** False once the object's storage was purged. */
  readonly isInitialized: () => boolean
}): HeraOperationContext["memoize"] {
  const { attempt, sql } = deps
  const current = currentAttemptParams(attempt)

  const stale = () =>
    new HeraOperationError({ operation: OPERATION, reason: "This attempt is no longer the operation's current one" })

  const step = <A>(thunk: () => A) =>
    Effect.try({
      try: () => {
        if (!deps.isInitialized()) throw stale()
        return thunk()
      },
      catch: (err) =>
        HeraOperationError.is(err) || HeraOperationFatalError.is(err)
          ? err
          : wrapSqlError(OPERATION, "Operation step storage failed")(err),
    })

  const read = (stepKey: string): string | undefined => {
    if (stepKey.trim().length === 0) {
      throw new HeraOperationFatalError({ reason: "A step key must be a non-empty string" })
    }
    if (deps.signal.aborted || sql.exec(`SELECT 1 FROM _hera_operations WHERE ${CURRENT_ATTEMPT}`, ...current).toArray().length === 0) {
      throw stale()
    }
    const [memo] = sql
      .exec(
        "SELECT value_json FROM _hera_operation_memos WHERE channel = ? AND op_id = ? AND generation = ? AND step_key = ?",
        attempt.channel,
        attempt.id,
        attempt.generation,
        stepKey
      )
      .toArray()
    return memo === undefined ? undefined : String(memo.value_json)
  }

  const write = (stepKey: string, valueJson: string): void => {
    if (deps.signal.aborted) throw stale()
    const written = sql
      .exec(
        `INSERT INTO _hera_operation_memos (channel, op_id, generation, step_key, value_json, created_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM _hera_operations WHERE ${CURRENT_ATTEMPT})
         ON CONFLICT(channel, op_id, generation, step_key) DO UPDATE SET value_json = excluded.value_json
         RETURNING step_key`,
        attempt.channel,
        attempt.id,
        attempt.generation,
        stepKey,
        valueJson,
        deps.now(),
        ...current
      )
      .toArray()
    if (written.length === 0) throw stale()
  }

  return (stepKey, schema, effect) =>
    Effect.flatMap(
      step(() => read(stepKey)),
      (stored) =>
        stored === undefined
          ? Effect.tap(effect, (value) =>
              step(() => write(stepKey, encodeForStorage(`The value of step ${stepKey}`, schema, value)))
            )
          : step(() => decodeStored(OPERATION, `The stored value of step ${stepKey}`, schema, stored))
    )
}
