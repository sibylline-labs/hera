import type * as Effect from "effect/Effect"
import type { OrgId } from "../../../core/schema/index.js"
import type { HeraSqlError, SyncEffect } from "../types.js"
import type { HeraOutboxBackoffOptions, OutboxDeliveryContext } from "./types.js"

/** The latest state of one `(channel, key)`, staged inside a transaction. */
export interface HeraStateOutboxInput<Payload = unknown> {
  /** Groups keys that share a receiver (default `default`). */
  readonly channel?: string | undefined
  /** What the state is of. A later write to the same `(channel, key)` replaces the pending one. */
  readonly key: string
  readonly payload: Payload
  /** Replaces the pending send time. Without it the row is due now, or when it already was if sooner. */
  readonly availableAt?: number | undefined
}

/** One pending state: the newest payload staged for its `(channel, key)`. */
export interface HeraStateOutboxRecord {
  readonly channel: string
  readonly key: string
  /** Strictly greater than every version this object staged before it, on any key. */
  readonly version: number
  readonly payload: unknown
  readonly payloadJson: string
  readonly requestId: string | null
  /** W3C `traceparent` of the span that staged this version, when it ran in one. */
  readonly traceparent?: string | undefined
  /** Failed deliveries of this version. */
  readonly attempts: number
  readonly nextAttemptAt: number
  readonly lastError: string | null
  readonly updatedAt: number
}

/** One entry a sink could not deliver; `reason` is redacted before it is stored or logged. */
export interface HeraStateOutboxFailure {
  readonly channel: string
  readonly key: string
  readonly reason: unknown
}

/** What a sink may resolve instead of nothing: the entries it failed. Every other one is acknowledged. */
export interface HeraStateOutboxDeliveryReport {
  readonly failed: ReadonlyArray<HeraStateOutboxFailure>
}

/** What a state sink returns: nothing (all delivered) or a report. */
export type HeraStateOutboxSinkResult =
  | Effect.Effect<void | HeraStateOutboxDeliveryReport, unknown, never>
  | Promise<void | HeraStateOutboxDeliveryReport>
  | void
  | HeraStateOutboxDeliveryReport

export type StateOutboxDeliverySink<Owner extends string = OrgId> = (
  records: ReadonlyArray<HeraStateOutboxRecord>,
  context: OutboxDeliveryContext<Owner>
) => HeraStateOutboxSinkResult

/** Stages the latest state of a `(channel, key)` in the current transaction. */
export type HeraStageState = <Payload = unknown>(
  input: HeraStateOutboxInput<Payload>
) => SyncEffect<HeraStateOutboxRecord, HeraSqlError>

/** The state outbox's part of a Hera Durable Object's options. */
export interface HeraStateOutboxOptions {
  /** Delivers due states, at most `outboxBatchSize` at a time. Without one every delivery fails and is retried. */
  readonly deliverStateOutboxBatch?: StateOutboxDeliverySink | undefined
  /** Delay between failed deliveries (default 1 s doubling to a 300 s cap); a state is retried for ever. */
  readonly stateOutboxBackoff?: HeraOutboxBackoffOptions | undefined
  /** Failed deliveries of one version before `hera.state_outbox.stalled` is logged at error (default 20). */
  readonly stateOutboxAlertAfterAttempts?: number | undefined
}
