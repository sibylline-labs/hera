import * as Effect from "effect/Effect"
import { HeraError } from "../../core/errors/index.js"

/**
 * Event-flow descriptors: what a producer sends and what a consumer handles, stated once in code
 * so the graph derives `emits` / `consumes` edges with no pragma. The shape is the
 * `@sibylline-labs/pragma` declarative descriptor convention, which pragma reads statically: call
 * `defineEventProducer` / `defineEventConsumer` with one object literal whose values are string
 * literals or arrays of them. A computed value is unreadable there, so keep these literal.
 */

/** What a consumer does with an event: run a handler, store it, or pass it on. */
export type HeraEventRole = "handle" | "archive" | "relay"

/** A producer's flow: the queue (or service, e.g. a bus) it sends to and the kinds it sends. */
export type HeraEventProducerFlow<K extends string = string> =
  | { readonly queue: string; readonly emits: ReadonlyArray<K> }
  | { readonly to: string; readonly emits: ReadonlyArray<K> }

/** A consumer's flow: where events arrive from, which kinds it takes, and what it does with them. */
export type HeraEventConsumerFlow<K extends string = string> = (
  | { readonly queue: string; readonly dead_letter_queue?: string }
  | { readonly from: string }
) & {
  readonly consumes: ReadonlyArray<K>
  readonly subjects?: ReadonlyArray<string>
  readonly role?: HeraEventRole
}

/** Declares a producer flow. Kinds keep their literal types. */
export function defineEventProducer<const K extends string>(
  flow: HeraEventProducerFlow<K>
): HeraEventProducerFlow<K> {
  return Object.freeze({ ...flow, emits: Object.freeze([...flow.emits]) })
}

/** Declares a consumer flow, for `Hera.queueConsumer({ flow })`. Kinds keep their literal types. */
export function defineEventConsumer<const K extends string>(
  flow: HeraEventConsumerFlow<K>
): HeraEventConsumerFlow<K> {
  return Object.freeze({ ...flow, consumes: Object.freeze([...flow.consumes]) })
}

/** The part of a Workers `Queue` binding a producer sends through. */
export interface HeraQueueSendBinding<B> {
  send(body: B, options?: QueueSendOptions): Promise<unknown>
}

/** The one raw `Queue.send` both producers go through; not part of the public barrel. */
export function sendOnce<B>(queue: HeraQueueSendBinding<B>, body: B, options?: QueueSendOptions): Promise<unknown> {
  // @pragma-allow boundary-raw-transport: this producer implements the governed queue boundary
  return queue.send(body, options)
}

/** A typed producer: it sends only the kinds its flow declares. */
export interface HeraQueueProducer<K extends string> {
  readonly flow: HeraEventProducerFlow<K>
  /**
   * Sends one body as `kind`. A kind outside `flow.emits` does not type-check; one that reaches
   * run time anyway fails with `bad_request` before anything is sent. A failed send fails with
   * `internal_error`, the binding's error as its cause.
   */
  send<B>(
    queue: HeraQueueSendBinding<B>,
    kind: K,
    body: B,
    options?: QueueSendOptions
  ): Effect.Effect<void, HeraError>
}

/** Builds a typed producer over a declared flow. */
export function queueProducer<const K extends string>(flow: HeraEventProducerFlow<K>): HeraQueueProducer<K> {
  const allowed = new Set<string>(flow.emits)
  return {
    flow,
    send: (queue, kind, body, options) =>
      allowed.has(kind)
        ? Effect.tryPromise({
            try: () => sendOnce(queue, body, options),
            catch: (cause) => new HeraError({ code: "internal_error", httpStatus: 500, cause }),
          })
        : Effect.fail(new HeraError({ code: "bad_request", httpStatus: 400 })),
  }
}
