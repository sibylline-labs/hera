import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import type { HeraCtx } from "../../core/context/index.js"
import type { HeraEventConsumerFlow } from "./flow.js"
import type {
  HeraQueueBatchInput,
  HeraQueueConsumerSpec,
  HeraQueueDecoded,
  HeraQueueError,
  HeraQueueInvalidMessage,
  HeraQueueMessage,
  HeraQueueMessageInput,
} from "./types.js"

/** The part of a Workers queue `Message` a unit consumer reads and settles. */
export interface HeraQueueSettleableMessage extends HeraQueueMessageInput {
  ack(): void
  retry(options?: QueueRetryOptions): void
}

/** The part of a Workers `MessageBatch` a unit consumer reads and settles. */
export interface HeraQueueSettleableBatch extends HeraQueueBatchInput {
  readonly messages: ReadonlyArray<HeraQueueSettleableMessage>
}

/** The messages of one batch that share a `groupBy` key, in arrival order. Never empty. */
export interface HeraQueueGroup<A> {
  readonly queue: string
  readonly key: string
  readonly messages: ReadonlyArray<HeraQueueMessage<A>>
}

/** What both unit modes take beside their handler. */
export interface HeraQueueUnitSpecBase<
  S extends Schema.Top | undefined,
  Env,
  E extends HeraQueueError,
> extends Omit<HeraQueueConsumerSpec<S, Env, E>, "settle" | "handler" | "retryDelaySeconds"> {
  /**
   * Delay for a retryable failure that carries no `retryAfter`, as seconds or as a function of the
   * message's 1-based `attempts`; defaults to 30.
   */
  readonly retryDelaySeconds?: number | ((attempts: number) => number) | undefined
  /**
   * Runs for each message whose body fails decode; its exit settles that message, so
   * `() => Effect.void` acks it. Omitted: the message is retried, and `max_retries` moves it to the
   * dead-letter queue.
   */
  readonly onInvalid?:
    | ((message: HeraQueueInvalidMessage, env: Env) => Effect.Effect<void, E, HeraCtx>)
    | undefined
}

/** `Hera.queueConsumer({ settle: "message" })`: one handler run, and one settlement, per message. */
export interface HeraQueueMessageSpec<
  S extends Schema.Top | undefined,
  Env,
  E extends HeraQueueError,
> extends HeraQueueUnitSpecBase<S, Env, E> {
  readonly settle: "message"
  readonly handler: (
    message: HeraQueueMessage<NoInfer<HeraQueueDecoded<S>>>,
    env: Env
  ) => Effect.Effect<void, E, HeraCtx>
}

/** `Hera.queueConsumer({ settle: "group" })`: one handler run, and one outcome, per `groupBy` key. */
export interface HeraQueueGroupSpec<
  S extends Schema.Top | undefined,
  Env,
  E extends HeraQueueError,
> extends HeraQueueUnitSpecBase<S, Env, E> {
  readonly settle: "group"
  /** The group a message belongs to. Hera never logs the key. */
  readonly groupBy: (message: HeraQueueMessage<NoInfer<HeraQueueDecoded<S>>>) => string
  readonly handler: (
    group: HeraQueueGroup<NoInfer<HeraQueueDecoded<S>>>,
    env: Env
  ) => Effect.Effect<void, E, HeraCtx>
}

type ContextualEnv<Env> = [NoInfer<Env>] extends [never] ? unknown : NoInfer<Env>

/**
 * Either unit spec with `Env` left out of inference, so an unannotated handler parameter is typed
 * from `schema` before a handler's own `env: Env` annotation is read.
 */
export type HeraQueueContextualUnitSpec<
  S extends Schema.Top | undefined,
  Env,
  E extends HeraQueueError,
> =
  | (Omit<HeraQueueMessageSpec<S, Env, E>, "handler" | "onInvalid"> & {
      readonly onInvalid?:
        | ((message: HeraQueueInvalidMessage, env: ContextualEnv<Env>) => Effect.Effect<void, E, HeraCtx>)
        | undefined
      readonly handler: (
        message: HeraQueueMessage<NoInfer<HeraQueueDecoded<S>>>,
        env: ContextualEnv<Env>
      ) => Effect.Effect<void, E, HeraCtx>
    })
  | (Omit<HeraQueueGroupSpec<S, Env, E>, "handler" | "onInvalid"> & {
      readonly onInvalid?:
        | ((message: HeraQueueInvalidMessage, env: ContextualEnv<Env>) => Effect.Effect<void, E, HeraCtx>)
        | undefined
      readonly handler: (
        group: HeraQueueGroup<NoInfer<HeraQueueDecoded<S>>>,
        env: ContextualEnv<Env>
      ) => Effect.Effect<void, E, HeraCtx>
    })

/** The Worker `queue` handler of a unit consumer: settles every message of the batch by itself. */
export type HeraQueueUnitConsumer<Env> = ((
  batch: HeraQueueSettleableBatch,
  env: Env,
  ctx?: { readonly waitUntil: (promise: Promise<unknown>) => void }
) => Promise<void>) & {
  /** The consumer's declared flow, when its spec set one. */
  readonly flow?: HeraEventConsumerFlow | undefined
}
