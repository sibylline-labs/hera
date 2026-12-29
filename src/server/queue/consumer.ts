import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { HeraCtx } from "../../core/context/index.js"
import { mintRequestId } from "../../core/context/request-id.js"
import { createHeraLogger } from "../../core/logger/index.js"
import { exitIsDefect } from "../../core/telemetry/hook.js"
import { decodeQueueBatch } from "./decode.js"
import {
  beginQueueInvocation,
  producerLinks,
  type QueueExecutionContext,
  queueCtx,
  sharedRequestId,
  writeLog,
} from "./invocation.js"
import {
  DEFAULT_QUEUE_RETRY_DELAY_SECONDS,
  type HeraQueueSettlement,
  settleQueueExit,
} from "./settle.js"
import type {
  HeraQueueBatch,
  HeraQueueBatchInput,
  HeraQueueConsumer,
  HeraQueueConsumerSpec,
  HeraQueueDecoded,
  HeraQueueError,
} from "./types.js"
import type {
  HeraQueueContextualUnitSpec,
  HeraQueueGroupSpec,
  HeraQueueMessageSpec,
  HeraQueueUnitConsumer,
} from "./unit-types.js"
import { unitConsumer } from "./units.js"

function applySettlement(batch: HeraQueueBatchInput, settlement: HeraQueueSettlement): unknown {
  try {
    if (settlement.kind === "ack") {
      batch.ackAll()
    } else if (settlement.delaySeconds !== undefined) {
      batch.retryAll({ delaySeconds: settlement.delaySeconds })
    } else {
      batch.retryAll()
    }
    return undefined
  } catch (error) {
    return error
  }
}

/**
 * Builds a Cloudflare Queues consumer boundary. Each body is decoded with `schema`; a
 * body that fails decode is logged (`hera.queue.message_invalid`, structure only) and handed to
 * the handler in `batch.invalid`, so it settles with its batch instead of failing it. The
 * handler's exit settles the whole batch exactly once (see `settleQueueExit`), and the returned
 * promise never rejects.
 *
 * With `settle: "message"` or `settle: "group"` the handler runs once per message, or once per
 * `groupBy` key, and its exit settles only those messages (see `unitConsumer`). That consumer
 * rejects in one case: a message's `retry()` and then `retryAll()` both threw.
 */
export function queueConsumer<
  Env = unknown,
  S extends Schema.Top | undefined = undefined,
  E extends HeraQueueError = never,
>(
  spec: HeraQueueContextualUnitSpec<S, Env, E>
): HeraQueueUnitConsumer<[Env] extends [never] ? unknown : Env>
export function queueConsumer<
  Env,
  S extends Schema.Top | undefined = undefined,
  E extends HeraQueueError = never,
>(spec: HeraQueueMessageSpec<S, Env, E> | HeraQueueGroupSpec<S, Env, E>): HeraQueueUnitConsumer<Env>
export function queueConsumer<
  Env = unknown,
  S extends Schema.Top | undefined = undefined,
  E extends HeraQueueError = never,
>(
  spec: Omit<HeraQueueConsumerSpec<S, Env, E>, "handler"> & {
    readonly handler: (
      batch: HeraQueueBatch<NoInfer<HeraQueueDecoded<S>>>,
      env: [NoInfer<Env>] extends [never] ? unknown : NoInfer<Env>
    ) => Effect.Effect<void, E, HeraCtx>
  }
): HeraQueueConsumer<[Env] extends [never] ? unknown : Env>
export function queueConsumer<
  Env,
  S extends Schema.Top | undefined = undefined,
  E extends HeraQueueError = never,
>(spec: HeraQueueConsumerSpec<S, Env, E>): HeraQueueConsumer<Env>
export function queueConsumer<
  Env = unknown,
  S extends Schema.Top | undefined = undefined,
  E extends HeraQueueError = never,
>(
  spec: HeraQueueConsumerSpec<S, Env, E> | HeraQueueMessageSpec<S, Env, E> | HeraQueueGroupSpec<S, Env, E>
): HeraQueueConsumer<Env> | HeraQueueUnitConsumer<Env> {
  if (spec.settle === "message" || spec.settle === "group") {
    return unitConsumer(spec)
  }
  const service = spec.service ?? spec.name
  const logger = spec.logger ?? createHeraLogger({ service })
  const defaultDelay = spec.retryDelaySeconds ?? DEFAULT_QUEUE_RETRY_DELAY_SECONDS

  const consume = async (
    input: HeraQueueBatchInput,
    env: Env,
    ctx?: QueueExecutionContext
  ): Promise<void> => {
    const invocation = beginQueueInvocation(spec, env, ctx)
    // Decoded before the span opens, so the span can link to the producers. A decode that throws
    // is retried inside the program, where it becomes the batch's defect, never a rejection.
    let decoded: ReturnType<typeof decodeQueueBatch<never>> | undefined
    try {
      decoded = decodeQueueBatch<never>(spec.schema, input)
    } catch {
      decoded = undefined
    }
    const traced = decoded === undefined ? [] : [...decoded.messages, ...decoded.invalid]
    const requestId = sharedRequestId(traced) ?? mintRequestId()
    const base = { queue: input.queue, requestId, size: input.messages.length }

    const program = Effect.suspend(() => {
      const batch = decoded ?? decodeQueueBatch<never>(spec.schema, input)
      return Effect.andThen(
        Effect.forEach(batch.invalid, (message) =>
          Effect.ignore(
            logger.error("hera.queue.message_invalid", {
              queue: input.queue,
              requestId,
              messageId: message.id,
              attempts: message.attempts,
              issues: message.issues,
            })
          )
        ),
        spec.handler(batch, env)
      )
    }).pipe(
      Effect.withSpan(spec.name, { kind: "consumer", links: producerLinks(traced) }),
      Effect.provide(HeraCtx.layer(queueCtx(service, requestId)))
    )

    // hera-allow: raw-effect-run
    const exit = await Effect.runPromiseExit(invocation.provide(program as Effect.Effect<void, HeraQueueError>))
    const settlement = settleQueueExit(exit, defaultDelay)
    const settleError = applySettlement(input, settlement)

    if (settlement.kind === "retry") {
      await writeLog(
        invocation,
        logger,
        settlement.event === "hera.queue.batch_retry" ? "warn" : "error",
        settlement.event,
        { ...base, ...settlement.fields }
      )
    }
    if (settleError !== undefined) {
      await writeLog(invocation, logger, "error", "hera.queue.settle_failed", { ...base, kind: settlement.kind })
    }
    invocation.end({ defect: exitIsDefect(exit) })
  }
  return spec.flow === undefined ? consume : Object.assign(consume, { flow: spec.flow })
}
