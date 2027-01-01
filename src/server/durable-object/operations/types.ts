import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraError } from "../../../core/errors/index.js"
import type { HeraOutboxBackoffOptions } from "../outbox/types.js"
import type { HeraSqlError, SyncEffect } from "../types.js"

/** An id already registered with another `op` or payload. The stored operation is unchanged. */
export const HeraOperationConflictError = HeraError.define("HeraOperationConflictError", {
  code: "idempotency_conflict",
  publicMessage: "This operation id is already registered with a different operation or payload",
  fields: {
    channel: Schema.String,
    id: Schema.String,
    op: Schema.String,
    conflict: Schema.Literals(["op", "payload"]),
  },
})
export type HeraOperationConflictError = InstanceType<typeof HeraOperationConflictError>

/** An operation call Hera cannot carry out: an unregistered `op`, a value its schema refuses, a stale attempt. */
export const HeraOperationError = HeraError.define("HeraOperationError", {
  code: "internal_error",
  publicMessage: "Durable operation failed",
  fields: { operation: Schema.String, reason: Schema.String },
})
export type HeraOperationError = InstanceType<typeof HeraOperationError>

/** Fail a handler with this to settle its operation `failed` now, with `reason` redacted and stored. */
export const HeraOperationFatalError = HeraError.define("HeraOperationFatalError", {
  code: "internal_error",
  publicMessage: "Durable operation failed and will not be retried",
  fields: { reason: Schema.String },
})
export type HeraOperationFatalError = InstanceType<typeof HeraOperationFatalError>

/** A schema that needs no services, so Hera can take its values to and from stored JSON. */
export type HeraOperationSchema<A> = Schema.Codec<A, any, never, never>

/** What one attempt knows about itself. */
export interface HeraOperationContext {
  readonly channel: string
  readonly id: string
  /** Set when the operation was registered; an id reused after a purge, or a budget renewed by a deploy, has a greater one. */
  readonly generation: number
  /** This attempt, from 1. */
  readonly attempt: number
  /** Aborts when the attempt times out. Pass it to `fetch`: a promise is not stopped by the timeout alone. */
  readonly signal: AbortSignal
  /**
   * Runs `effect` once per operation: a later attempt answers the stored value instead. `stepKey`
   * names the step and must be unique in the handler. The value is stored after the effect ran, so a
   * step cut off in between runs again. Fails without running it when this attempt timed out or is no
   * longer current, and without storing the value when that happened while it ran.
   */
  readonly memoize: <A, E>(
    stepKey: string,
    schema: HeraOperationSchema<A>,
    effect: Effect.Effect<A, E, never>
  ) => Effect.Effect<A, E | HeraOperationError | HeraOperationFatalError | HeraSqlError, never>
}

/** One kind of operation: its payload, its result, and the handler that takes one to the other. */
export interface HeraOperationDefinition<Payload, Result, Self = any> {
  readonly payload: HeraOperationSchema<Payload>
  readonly result: HeraOperationSchema<Result>
  /** One attempt. It may run more than once: put each external call in a `ctx.memoize` step. */
  readonly run: (
    payload: Payload,
    ctx: HeraOperationContext,
    self: Self
  ) => Effect.Effect<Result, unknown, never> | Promise<Result> | Result
  /** How long an attempt runs, and how long a lost one holds the operation (default 60 s; at most 14 minutes). */
  readonly attemptTimeoutMs?: number | undefined
  /** Attempts before the operation settles `failed` (default 20). */
  readonly maxAttempts?: number | undefined
  /**
   * How long a completed operation stays after it completed or was last enqueued again, whichever is
   * later; then the alarm deletes it, and the same id would run anew. Set it longer than any caller
   * keeps retrying. Unset, negative or not finite keeps it until `purgeOperationsBefore`. A failed
   * operation always stays. A change to this value reaches a completed operation when it is next enqueued again.
   */
  readonly retentionMs?: number | undefined
  /** Delay between attempts (default 1 s doubling to a 300 s cap). */
  readonly backoff?: HeraOutboxBackoffOptions | undefined
  /** Whether a failure is worth another attempt (default: always). Not asked about a timeout. */
  readonly isRetryable?: ((error: unknown) => boolean) | undefined
}

/** The object options that durable operations read. */
export interface HeraOperationOptions {
  /**
   * The code version this object runs, e.g. `env.CF_VERSION_METADATA?.id`. An operation that failed
   * only because `maxAttempts` was spent is retried with a fresh budget when this differs from the
   * version its budget began under. Unset or blank renews nothing.
   */
  readonly deployVersion?: string | undefined
}

/** The operations a Durable Object class runs, declared as `static operations = { ... }`. */
export type HeraOperationRegistry<Self = any> = Readonly<Record<string, HeraOperationDefinition<any, any, Self>>>

export type HeraOperationStatus = "pending" | "completed" | "failed"

/** An operation to register inside a transaction. */
export interface HeraOperationInput<Payload = unknown> {
  /** Groups ids, and is what `purgeOperationsBefore` purges by (default `default`). */
  readonly channel?: string | undefined
  /** The idempotency key, unique in its channel. */
  readonly id: string
  /** A name in the class's `static operations`. */
  readonly op: string
  /** The payload as JSON: what the definition's `payload` schema decodes. */
  readonly payload: Payload
}

/** The operation an enqueue answers: the one it wrote, or the one already there. */
export interface HeraOperationHandle {
  readonly channel: string
  readonly id: string
  readonly op: string
  readonly generation: number
  readonly attempt: number
  readonly status: HeraOperationStatus
  /** False when the same operation was already registered. */
  readonly created: boolean
}

/**
 * Registers an operation in the current transaction, due at once. The same `(channel, id)`, `op` and
 * payload again (in any key order) runs nothing, whatever the operation's status; it only restarts
 * the `retentionMs` window of a completed one.
 */
export type HeraEnqueueOperation = <Payload = unknown>(
  input: HeraOperationInput<Payload>
) => SyncEffect<HeraOperationHandle, HeraOperationConflictError | HeraOperationError | HeraSqlError>

export type HeraOperationDrainStatus =
  | { readonly drained: true }
  | { readonly drained: false; readonly waitUntilMs: number }

export type HeraOperationResult<Result = unknown> =
  | { readonly status: "not_found" }
  | {
      readonly status: "pending"
      readonly attempt: number
      readonly nextAttemptAt: number
      readonly lastError: string | null
    }
  | { readonly status: "completed"; readonly result: Result }
  /** `error` is the last attempt's redacted reason. */
  | {
      readonly status: "failed"
      readonly error: string
      readonly cancelled?: boolean | undefined
      readonly drainUntil?: number | null | undefined
    }

/** `this.operations`; narrow it with `declare readonly operations: HeraOperations<typeof MyDO.operations>`. */
export interface HeraOperations<
  Registry extends HeraOperationRegistry = Readonly<Record<string, HeraOperationDefinition<any, unknown>>>,
> {
  /** Where an operation stands. An id held by another `op` answers `not_found`. A pure read. */
  getOperationResult<Name extends keyof Registry & string>(
    op: Name,
    id: string,
    channel?: string
  ): HeraOperationResult<Registry[Name] extends HeraOperationDefinition<any, infer Result, any> ? Result : never>
  /**
   * Cancels a pending operation inside a transaction, aborting any live attempt's `AbortSignal` and
   * keeping a monotonic `drainUntil` floor when an attempt was in flight or previously timed out.
   * Answers true when a pending operation was cancelled.
   */
  cancelOperation(id: string, channel?: string): SyncEffect<boolean, HeraSqlError>
  /** Whether the operation is no longer pending and every timed-out/cancelled attempt window has elapsed. */
  getDrainStatus<Name extends keyof Registry & string>(
    op: Name,
    id: string,
    channel?: string
  ): HeraOperationDrainStatus
  /**
   * Deletes the operations of one channel (default `default`) that settled before `cutoffMs`, and
   * answers how many. A pending operation is never deleted. A purged id can be registered again.
   */
  purgeOperationsBefore(cutoffMs: number, channel?: string): SyncEffect<number, HeraSqlError>
}
