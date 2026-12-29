import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import type { HeraLogger } from "../../../core/logger/index.js"
import { summarizeRedactedReason } from "../sql/storage-adapter.js"
import type { HeraStateOutboxSettings } from "./options.js"
import { liftCallbackResult } from "../../../core/fn/callback-result.js"
import {
  countPendingStates,
  readDueStateBatch,
  readNextStateOutboxRetryAt,
  settleStateBatch,
  type StateAttemptFailure,
} from "./state-store.js"
import type {
  HeraStateOutboxDeliveryReport,
  HeraStateOutboxRecord,
  HeraStateOutboxSinkResult,
} from "./state-types.js"
import type { HeraOutboxDrainResult } from "./types.js"

const EMPTY_DRAIN: HeraOutboxDrainResult = { drained: 0, failed: 0, remaining: 0, nextRetryAt: null }

/** The batch's failures: every record when the sink failed, else the ones its report names. */
function failuresOf(
  batch: ReadonlyArray<HeraStateOutboxRecord>,
  delivery: Exit.Exit<void | HeraStateOutboxDeliveryReport, unknown>
): ReadonlyArray<StateAttemptFailure> {
  if (delivery._tag === "Failure") {
    const reason = summarizeRedactedReason(Cause.squash(delivery.cause), "State outbox batch delivery failed")
    return batch.map((record) => ({ record, reason }))
  }
  const failed = delivery.value?.failed ?? []
  return batch.flatMap((record) => {
    const named = failed.find((f) => f.channel === record.channel && f.key === record.key)
    return named === undefined
      ? []
      : [{ record, reason: summarizeRedactedReason(named.reason, "State outbox delivery failed") }]
  })
}

/**
 * One pass: the due states go to the sink, then each is settled against the version that was sent.
 * The rows stay in storage while the sink runs, so a pass that is handed off or lost with its
 * instance loses none; the sink may then see a version twice.
 */
export function drainStateOutboxEffect(options: {
  readonly storage: DurableObjectStorage
  /** Identity fields every log line carries (`orgId` on a tenant DO). */
  readonly logFields: Readonly<Record<string, unknown>>
  /** The pass's time, which decides what is due. */
  readonly nowMs: number
  /** The live clock, read when a delivery fails: it may have run for minutes. */
  readonly now: () => number
  readonly settings: HeraStateOutboxSettings
  readonly logger: HeraLogger
  /** False before the first write, and once storage was purged (`deleteAll`) while the delivery awaited. */
  readonly isInitialized: () => boolean
  readonly deliverBatch: (records: ReadonlyArray<HeraStateOutboxRecord>) => HeraStateOutboxSinkResult
}): Effect.Effect<HeraOutboxDrainResult, never, never> {
  const { storage, settings } = options
  const answer = (drained: number, failed: number): HeraOutboxDrainResult => ({
    drained,
    failed,
    remaining: countPendingStates(storage.sql),
    nextRetryAt: readNextStateOutboxRetryAt(storage.sql),
  })
  return Effect.gen(function* () {
    if (!options.isInitialized()) {
      return EMPTY_DRAIN
    }
    const batch = readDueStateBatch(storage.sql, options.nowMs, settings.batchSize)
    if (batch.length === 0) {
      return answer(0, 0)
    }
    const delivery = yield* Effect.exit(
      Effect.try({ try: () => options.deliverBatch(batch), catch: (err) => err }).pipe(
        Effect.flatMap((res) => liftCallbackResult(res))
      )
    )
    if (!options.isInitialized()) {
      return EMPTY_DRAIN
    }

    const failures = failuresOf(batch, delivery)
    const failedRecords = new Set(failures.map((failure) => failure.record))
    const { acknowledged, failed } = settleStateBatch({
      storage,
      delivered: batch.filter((record) => !failedRecords.has(record)),
      failures,
      nowMs: Math.max(options.nowMs, options.now()),
      backoff: settings.backoff,
    })
    if (failed.length > 0) {
      yield* options.logger.warn("hera.state_outbox.flush_failed", {
        ...options.logFields,
        failedCount: failed.length,
        reason: failed[0]?.lastError,
      })
    }
    const stalled = failed.filter((record) => record.attempts >= settings.alertAfterAttempts)
    if (stalled.length > 0) {
      const worst = stalled.reduce((a, b) => (b.attempts > a.attempts ? b : a))
      yield* options.logger.error("hera.state_outbox.stalled", {
        ...options.logFields,
        stalledCount: stalled.length,
        channel: worst.channel,
        key: worst.key,
        version: worst.version,
        attempts: worst.attempts,
        lastError: worst.lastError,
      })
    }
    return answer(acknowledged, failed.length)
  })
}
