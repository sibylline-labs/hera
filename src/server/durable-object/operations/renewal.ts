import * as Effect from "effect/Effect"
import type { HeraLogger } from "../../../core/logger/index.js"
import { summarizeRedactedReason } from "../sql/storage-adapter.js"
import { COLUMNS, type OperationRow, takeGeneration, toOperationRow } from "./store.js"

export interface RenewalDeps {
  readonly storage: DurableObjectStorage
  readonly now: () => number
  readonly isInitialized: () => boolean
  /** The code version this instance runs; `undefined` renews nothing. */
  readonly deployVersion: string | undefined
  readonly logger: HeraLogger
  readonly logFields: Readonly<Record<string, unknown>>
}

/** A version is a non-blank string; anything else is no version. */
export const toDeployVersion = (value: string | undefined): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined

/**
 * Gives every operation that spent its budget under another version a fresh one, due now, and answers
 * them. Each takes a new generation, so an attempt of the old budget still running writes nothing,
 * and its finished steps move to that generation, so they do not run again.
 */
export function renewExhausted(deps: RenewalDeps): ReadonlyArray<OperationRow> {
  const { deployVersion, storage } = deps
  const { sql } = storage
  if (deployVersion === undefined) return []
  return storage.transactionSync(() =>
    sql
      .exec(`SELECT ${COLUMNS} FROM _hera_operations WHERE exhausted = 1 AND budget_version IS NOT ?`, deployVersion)
      .toArray()
      .map((stored) => {
        const row = toOperationRow(stored)
        const generation = takeGeneration(sql)
        const nowMs = deps.now()
        sql
          .exec(
            `UPDATE _hera_operations SET status = 'pending', generation = ?, attempt = 0, next_attempt_at = ?,
               budget_version = ?, exhausted = 0, updated_at = ? WHERE channel = ? AND id = ?`,
            generation,
            nowMs,
            deployVersion,
            nowMs,
            row.channel,
            row.id
          )
          .toArray()
        sql
          .exec(
            "UPDATE _hera_operation_memos SET generation = ? WHERE channel = ? AND op_id = ? AND generation = ?",
            generation,
            row.channel,
            row.id,
            row.generation
          )
          .toArray()
        return { ...row, generation }
      })
  )
}

export function logRenewed(deps: RenewalDeps, renewed: ReadonlyArray<OperationRow>): Effect.Effect<void> {
  return Effect.forEach(
    renewed,
    ({ channel, generation, id, lastError, op }) =>
      deps.logger.warn("hera.operations.renewed", {
        ...deps.logFields,
        channel,
        operationId: id,
        op,
        generation,
        deployVersion: deps.deployVersion,
        reason: lastError,
      }),
    { discard: true }
  )
}

/** Renews when the object wakes. A failure is logged, never thrown: a throw here would keep the object from starting. */
export function renewOnWake(deps: RenewalDeps): void {
  if (deps.deployVersion === undefined || !deps.isInitialized()) return
  let outcome: Effect.Effect<void>
  try {
    outcome = logRenewed(deps, renewExhausted(deps))
  } catch (err) {
    const reason = summarizeRedactedReason(err, "Failed to renew operations")
    outcome = deps.logger.error("hera.operations.renew_failed", { ...deps.logFields, reason })
  }
  // hera-allow: raw-effect-run
  Effect.runFork(outcome)
}
