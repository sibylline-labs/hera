import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { HeraCtx } from "../../core/context/index.js"
import { HeraError } from "../../core/errors/index.js"
import { isEffectResult } from "../../core/fn/callback-result.js"
import { fn } from "../../core/fn/index.js"
import type { HeraLogger } from "../../core/logger/index.js"
import { HeraSchema } from "../../core/schema/index.js"
import type { HeraTelemetry } from "../../core/telemetry/types.js"
import type { DoorSpec } from "../../core/v1/descriptors.js"
import { resolveWireSrn } from "../../core/v1/envelope.js"
import type { ObjSrn } from "../../core/v1/srn.js"
import { isQueueWireMessage } from "../../core/v1/types.js"
import { queueConsumer } from "../queue/consumer.js"
import type { HeraQueueBatchInput, HeraQueueError } from "../queue/types.js"
import { freezeDoorSpec } from "./freeze.js"

/** Decoder accepted by `queueDoor`: an Effect `Schema.Top` or a sync/Effect decode function. */
export type QueueDoorDecoder<A = unknown> =
  | Schema.Top
  | ((body: unknown) => A | null | Effect.Effect<A, HeraError>)

/** Infers the decoded message payload type from a `QueueDoorDecoder`. */
export type QueueDoorDecoded<Dec> =
  Dec extends Schema.Top
    ? Dec["Type"]
    : Dec extends (body: unknown) => Effect.Effect<infer A, any, any>
      ? A
      : Dec extends (body: unknown) => infer A
        ? Exclude<A, null | undefined>
        : unknown

/** Decoded message handed to `queueDoor.handle`. */
export interface QueueDoorMessage<A> {
  readonly id: string
  readonly timestamp: Date
  readonly attempts: number
  /** Declared object SRN when sent via `queueClient`, else `undefined`. */
  readonly obj?: ObjSrn | undefined
  readonly body: A
  readonly traceparent?: string | undefined
  readonly requestId?: string | undefined
}

/** Rejected message handed to `queueDoor.onInvalid` (never exposes raw values in logs). */
export interface QueueDoorInvalidMessage {
  readonly id: string
  readonly timestamp: Date
  readonly attempts: number
  readonly body: unknown
  readonly obj?: ObjSrn | undefined
  readonly reason: "undeclared_object" | "envelope_mismatch" | "decode_failed"
}

/** Common fields shared by every `queueDoor` specification overload. */
export interface QueueDoorSpecBase<
  D extends DoorSpec,
  A,
  Env,
  E extends HeraQueueError,
> {
  /** Queue consumer door descriptor (`via: "queue:pull"`, `exposure: "queue"`, `accepts`). */
  readonly door: D
  /** Span / operation name; defaults to `door.door`. */
  readonly name?: string | undefined
  readonly service?: string | undefined
  /** Per-message Effect handler. Any failure or defect fails closed (retries the batch). */
  readonly handle: (
    message: QueueDoorMessage<NoInfer<A>>,
    env: NoInfer<Env>
  ) => Effect.Effect<void, E, HeraCtx>
  /**
   * Optional handler for invalid messages (undeclared `obj`, envelope mismatch, or decode failure).
   * When omitted, `queueDoor` fails closed (`400 bad_request` → batch retry/DLQ).
   */
  readonly onInvalid?:
    | ((invalid: QueueDoorInvalidMessage, env: Env) => Effect.Effect<void, E, HeraCtx>)
    | undefined
  /** Delay for retryable failures lacking `retryAfter`; defaults to 30s. */
  readonly retryDelaySeconds?: number | undefined
  readonly logger?: HeraLogger | undefined
  readonly telemetry?: HeraTelemetry | ((env: Env) => HeraTelemetry | undefined) | undefined
}

/** Specification for `queueDoor`. */
export interface QueueDoorSpec<
  D extends DoorSpec,
  Dec extends QueueDoorDecoder<any> | undefined,
  Env,
  E extends HeraQueueError,
> extends QueueDoorSpecBase<D, QueueDoorDecoded<Dec>, Env, E> {
  /** Decodes each message payload (Effect `Schema.Top`, sync decoder, or Effect decoder). */
  readonly decode?: Dec
}

/** Executable Cloudflare Queues consumer carrying its frozen Pragma v1 `DoorSpec` on `.door`. */
export type QueueDoor<D extends DoorSpec = DoorSpec, Env = unknown> = ((
  batch: HeraQueueBatchInput,
  env: Env,
  ctx?: { readonly waitUntil: (promise: Promise<unknown>) => void }
) => Promise<void>) & {
  readonly door: D
}

type DecodeOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: "decode_failed" }

function decodePayload<A>(
  decoder: QueueDoorDecoder<any> | undefined,
  rawPayload: unknown
): Effect.Effect<DecodeOutcome<A>, never, never> {
  if (decoder === undefined) {
    return Effect.succeed({ ok: true, value: rawPayload as A })
  }
  if (Schema.isSchema(decoder)) {
    const decoded = HeraSchema.decodeResult(decoder, rawPayload)
    if (decoded._tag === "Success") {
      return Effect.succeed({ ok: true, value: decoded.success as A })
    }
    return Effect.succeed({ ok: false, reason: "decode_failed" })
  }
  const decodeFn = decoder
  return Effect.suspend(() => {
    const result = decodeFn(rawPayload)
    if (isEffectResult(result)) {
      return (result as Effect.Effect<A, unknown, never>).pipe(
        Effect.map((value): DecodeOutcome<A> => ({ ok: true, value })),
        Effect.catch(() =>
          Effect.succeed<DecodeOutcome<A>>({ ok: false, reason: "decode_failed" })
        )
      )
    }
    if (result === null || result === undefined) {
      return Effect.succeed<DecodeOutcome<A>>({ ok: false, reason: "decode_failed" })
    }
    return Effect.succeed<DecodeOutcome<A>>({ ok: true, value: result as A })
  }).pipe(
    Effect.catchDefect(() =>
      Effect.succeed<DecodeOutcome<A>>({ ok: false, reason: "decode_failed" })
    )
  )
}

/**
 * Unified Effectful queue consumer boundary combining a `defineDoor` descriptor, wire envelope
 * (`srn:wire:`) & `accepts` verification, payload decoding, per-message Effect handling, and
 * fail-closed `ackAll` / `retryAll` settlement.
 */
export function queueDoor<
  const D extends DoorSpec,
  S extends Schema.Top,
  Env = unknown,
  E extends HeraQueueError = HeraError,
>(spec: QueueDoorSpecBase<D, S["Type"], Env, E> & { readonly decode: S }): QueueDoor<D, Env>
export function queueDoor<
  const D extends DoorSpec,
  A,
  Env = unknown,
  E extends HeraQueueError = HeraError,
>(
  spec: QueueDoorSpecBase<D, A, Env, E> & {
    readonly decode: (body: unknown) => Effect.Effect<A, HeraError>
  }
): QueueDoor<D, Env>
export function queueDoor<
  const D extends DoorSpec,
  A,
  Env = unknown,
  E extends HeraQueueError = HeraError,
>(
  spec: QueueDoorSpecBase<D, A, Env, E> & { readonly decode: (body: unknown) => A | null }
): QueueDoor<D, Env>
export function queueDoor<
  const D extends DoorSpec,
  Env = unknown,
  E extends HeraQueueError = HeraError,
>(spec: QueueDoorSpecBase<D, unknown, Env, E> & { readonly decode?: undefined }): QueueDoor<D, Env>
export function queueDoor<
  const D extends DoorSpec,
  Dec extends QueueDoorDecoder<any> | undefined = undefined,
  Env = unknown,
  E extends HeraQueueError = HeraError,
>(spec: QueueDoorSpec<D, Dec, Env, E>): QueueDoor<D, Env> {
  const frozenDoor = freezeDoorSpec(spec.door)
  const expectedEnvelope =
    frozenDoor.envelope === undefined ? undefined : resolveWireSrn(frozenDoor.envelope)
  const opName = spec.name ?? frozenDoor.door
  const allowedObjects = new Set<string>(frozenDoor.accepts)

  const batchHandler = fn(opName)(function* (
    batch: {
      readonly queue: string
      readonly messages: ReadonlyArray<{
        readonly id: string
        readonly timestamp: Date
        readonly attempts: number
        readonly body: unknown
        readonly traceparent?: string | undefined
        readonly requestId?: string | undefined
      }>
    },
    env: Env
  ) {
    for (const msg of batch.messages) {
      let wireObj: ObjSrn | undefined
      let rawPayload: unknown = msg.body
      let contractRejection: "undeclared_object" | "envelope_mismatch" | undefined

      if (isQueueWireMessage(msg.body)) {
        wireObj = msg.body.obj
        rawPayload = msg.body.payload
        if (allowedObjects.size > 0 && !allowedObjects.has(wireObj)) {
          contractRejection = "undeclared_object"
        } else if (expectedEnvelope !== undefined && msg.body.envelope !== expectedEnvelope) {
          contractRejection = "envelope_mismatch"
        }
      }

      if (contractRejection !== undefined) {
        const invalid: QueueDoorInvalidMessage = {
          id: msg.id,
          timestamp: msg.timestamp,
          attempts: msg.attempts,
          body: msg.body,
          ...(wireObj === undefined ? {} : { obj: wireObj }),
          reason: contractRejection,
        }
        if (spec.onInvalid !== undefined) {
          yield* spec.onInvalid(invalid, env)
          continue
        }
        return yield* Effect.fail(
          HeraError.badRequest("Queue message rejected by door contract", {
            fields: { door: frozenDoor.door, reason: contractRejection, messageId: msg.id },
          })
        )
      }

      const decoded = yield* decodePayload<QueueDoorDecoded<Dec>>(spec.decode, rawPayload)
      if (!decoded.ok) {
        const invalid: QueueDoorInvalidMessage = {
          id: msg.id,
          timestamp: msg.timestamp,
          attempts: msg.attempts,
          body: msg.body,
          ...(wireObj === undefined ? {} : { obj: wireObj }),
          reason: decoded.reason,
        }
        if (spec.onInvalid !== undefined) {
          yield* spec.onInvalid(invalid, env)
          continue
        }
        return yield* Effect.fail(
          HeraError.badRequest("Queue message failed decode", {
            fields: { door: frozenDoor.door, reason: decoded.reason, messageId: msg.id },
          })
        )
      }

      const message: QueueDoorMessage<QueueDoorDecoded<Dec>> = {
        id: msg.id,
        timestamp: msg.timestamp,
        attempts: msg.attempts,
        body: decoded.value,
        ...(wireObj === undefined ? {} : { obj: wireObj }),
        ...(msg.traceparent === undefined ? {} : { traceparent: msg.traceparent }),
        ...(msg.requestId === undefined ? {} : { requestId: msg.requestId }),
      }
      yield* spec.handle(message, env)
    }
  })

  const consume = queueConsumer<Env, undefined, E | HeraError>({
    name: opName,
    ...(spec.service === undefined ? {} : { service: spec.service }),
    ...(spec.retryDelaySeconds === undefined ? {} : { retryDelaySeconds: spec.retryDelaySeconds }),
    ...(spec.logger === undefined ? {} : { logger: spec.logger }),
    ...(spec.telemetry === undefined ? {} : { telemetry: spec.telemetry }),
    handler: batchHandler,
  })

  return Object.assign(consume, { door: frozenDoor })
}
