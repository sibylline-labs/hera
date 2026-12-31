import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import { HeraCtx } from "../../core/context/index.js"
import { HeraError } from "../../core/errors/index.js"
import { fn } from "../../core/fn/index.js"
import { HeraSchema } from "../../core/schema/index.js"
import { currentTraceparent } from "../../core/telemetry/traceparent.js"
import { QUEUE_LIMITS, utf8Bytes } from "../durable-object/outbox/send-chunks.js"
import { type HeraQueueSendBinding, sendOnce } from "./flow.js"
import { wrapTraceEnvelope } from "./trace-envelope.js"

/** Seconds a caller is told to wait after the queue refused or failed a send. */
const SEND_RETRY_AFTER_SECONDS = 30

export interface HeraQueueSendOptions {
  /**
   * Sends the body with the current span's `traceparent` and `HeraCtx.requestId`, in the envelope
   * `Hera.queueConsumer` unwraps. Default `false`: the body goes bare.
   */
  readonly trace?: boolean | undefined
  readonly delaySeconds?: number | undefined
}

const invalid = (options?: { readonly issues?: HeraError["issues"] }): HeraError =>
  new HeraError({ code: "invalid_request", httpStatus: 400, ...options })

/** The body as a `"json"` consumer receives it; fails when JSON cannot carry it. */
const toWire = (body: unknown): Effect.Effect<unknown, HeraError> =>
  Effect.suspend(() => {
    try {
      const json = JSON.stringify(body) as string | undefined
      return json === undefined ? Effect.fail(invalid()) : Effect.succeed(JSON.parse(json) as unknown)
    } catch {
      // The thrown value can quote the body, so it is dropped.
      return Effect.fail(invalid())
    }
  })

const errorName = (cause: unknown): string => (cause instanceof Error ? cause.name : "unknown")

const send = fn("HeraQueue.send")(function* (
  queue: HeraQueueSendBinding<unknown>,
  schema: Schema.Top & { readonly DecodingServices: never },
  body: unknown,
  options: HeraQueueSendOptions
) {
  const wire = yield* toWire(body)
  yield* HeraSchema.decodeUnknownEffectStrict(schema, wire).pipe(
    Effect.mapError((error) => invalid({ issues: error.issues }))
  )
  let message = wire
  if (options.trace === true) {
    const traceparent = yield* currentTraceparent
    const ctx = yield* Effect.serviceOption(HeraCtx)
    message = wrapTraceEnvelope({ payload: wire, traceparent, requestId: Option.getOrNull(ctx)?.requestId ?? null })
  }
  const bytes = utf8Bytes(JSON.stringify(message)) + QUEUE_LIMITS.metadataBytes
  if (bytes > QUEUE_LIMITS.maxMessageBytes) {
    return yield* Effect.fail(
      new HeraError({
        code: "payload_too_large",
        httpStatus: 413,
        fields: { bytes, limit: QUEUE_LIMITS.maxMessageBytes },
      })
    )
  }
  yield* Effect.tryPromise({
    try: () =>
      sendOnce(queue, message, {
        contentType: "json",
        ...(options.delaySeconds !== undefined ? { delaySeconds: options.delaySeconds } : {}),
      }),
    catch: (cause) =>
      new HeraError({
        code: "service_unavailable",
        httpStatus: 503,
        retryAfter: SEND_RETRY_AFTER_SECONDS,
        cause: { name: errorName(cause) },
      }),
  })
})

/**
 * Sends one body to a queue from a stateless Worker, with no outbox. The body's JSON form is
 * decoded strictly with `schema` (unknown keys are refused) before anything is sent, and it is
 * sent as `contentType: "json"`, so a consumer decoding with the same schema receives what was
 * checked. One try; the error never carries the body.
 *
 * - `invalid_request` (400): JSON cannot carry the body, or the schema refuses it (`issues`).
 * - `payload_too_large` (413): over `QUEUE_LIMITS.maxMessageBytes`, with `fields.bytes` (UTF-8
 *   bytes plus metadata, as the outbox counts) and `fields.limit`.
 * - `service_unavailable` (503, `retryAfter`): the send failed; `cause` keeps only its name.
 */
export function queueSend<S extends Schema.Top & { readonly DecodingServices: never }>(
  queue: HeraQueueSendBinding<unknown>,
  schema: S,
  body: NoInfer<S["Encoded"]>,
  options: HeraQueueSendOptions = {}
): Effect.Effect<void, HeraError> {
  return send(queue, schema, body, options)
}
