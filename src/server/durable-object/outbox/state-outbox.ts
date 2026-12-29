import type * as Effect from "effect/Effect"
import type { HeraLogger } from "../../../core/logger/index.js"
import type { RequestId } from "../../../core/schema/index.js"
import type { HeraSqlError, HeraTenantDurableObjectOptions, SyncEffect } from "../types.js"
import { resolveStateOutboxSettings } from "./options.js"
import { drainStateOutboxEffect } from "./state-drainer.js"
import { readPendingStateRecords, stageStateRecord } from "./state-store.js"
import type {
  HeraStateOutboxInput,
  HeraStateOutboxRecord,
  HeraStateOutboxSinkResult,
} from "./state-types.js"
import type { HeraOutboxDrainResult, OutboxDeliveryContext } from "./types.js"

/** The latest-state outbox of one object instance. Every read answers empty on an uninitialised object. */
export interface StateOutbox {
  readonly stage: (input: HeraStateOutboxInput) => SyncEffect<HeraStateOutboxRecord, HeraSqlError>
  readonly pending: () => ReadonlyArray<HeraStateOutboxRecord>
  readonly drain: (nowMs: number) => Effect.Effect<HeraOutboxDrainResult, never, never>
  /** Hands records to the configured sink; with none it throws, so the states stay pending and are retried. */
  readonly deliver: (records: ReadonlyArray<HeraStateOutboxRecord>) => HeraStateOutboxSinkResult
}

export function createStateOutbox(deps: {
  readonly storage: DurableObjectStorage
  readonly now: () => number
  readonly options: HeraTenantDurableObjectOptions | undefined
  readonly context: OutboxDeliveryContext<any>
  readonly getActiveRequestId: () => RequestId | undefined
  readonly isInitialized: () => boolean
  /** The object's overridable delivery method, whose default is `deliver`. */
  readonly deliverBatch: (records: ReadonlyArray<HeraStateOutboxRecord>) => HeraStateOutboxSinkResult
  readonly logger: HeraLogger
  readonly logFields: Readonly<Record<string, unknown>>
}): StateOutbox {
  const settings = resolveStateOutboxSettings(deps.options)
  const sink = deps.options?.deliverStateOutboxBatch
  return {
    stage: (input) => stageStateRecord({ ...deps, input }),
    pending: () => (deps.isInitialized() ? readPendingStateRecords(deps.storage.sql) : []),
    drain: (nowMs) => drainStateOutboxEffect({ ...deps, settings, nowMs }),
    deliver: (records) => {
      if (sink === undefined) throw new Error("No deliverStateOutboxBatch is configured")
      return sink(records, deps.context)
    },
  }
}
