import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Schema from "effect/Schema"
import { HeraCtx } from "../../core/context/index.js"
import { mintRequestId } from "../../core/context/request-id.js"
import { createHeraLogger } from "../../core/logger/index.js"
import {
  beginQueueInvocation,
  producerLinks,
  type QueueExecutionContext,
  queueCtx,
  sharedRequestId,
  writeLog,
} from "./invocation.js"
import { planUnits, type QueueUnit } from "./plan-units.js"
import { DEFAULT_QUEUE_RETRY_DELAY_SECONDS, type HeraQueueSettlement, settleQueueExit } from "./settle.js"
import type { HeraQueueError } from "./types.js"
import type {
  HeraQueueGroupSpec,
  HeraQueueMessageSpec,
  HeraQueueSettleableBatch,
  HeraQueueSettleableMessage,
  HeraQueueUnitConsumer,
} from "./unit-types.js"

type RetryEvent = Extract<HeraQueueSettlement, { readonly kind: "retry" }>["event"]

const UNIT_EVENTS: Readonly<Record<RetryEvent, string>> = {
  "hera.queue.batch_retry": "hera.queue.message_retry",
  "hera.queue.batch_failed": "hera.queue.message_failed",
  "hera.queue.batch_defect": "hera.queue.message_defect",
}

/** A message's own retry delay. A delay function that throws gets the default; `settleQueueExit` bounds it. */
function delayFor(delay: number | ((attempts: number) => number) | undefined, attempts: number): number {
  if (typeof delay !== "function") return delay ?? DEFAULT_QUEUE_RETRY_DELAY_SECONDS
  try {
    return delay(attempts)
  } catch {
    return DEFAULT_QUEUE_RETRY_DELAY_SECONDS
  }
}

/** The settlement for an exit. One whose failure cannot even be read (`Effect.fail(null)`) is a defect. */
function settlementFor(exit: Exit.Exit<void, HeraQueueError>, delaySeconds: number): HeraQueueSettlement {
  try {
    return settleQueueExit(exit, delaySeconds)
  } catch {
    return { kind: "retry", event: "hera.queue.batch_defect", fields: { defect: "Unknown" } }
  }
}

/** Runs `make`'s effect in a fiber of its own, so however it ends, this fiber goes on with its exit. */
const isolated = <A, E, R>(make: () => Effect.Effect<A, E, R>): Effect.Effect<Exit.Exit<A, E>, never, R> =>
  Effect.flatMap(Effect.forkChild(Effect.suspend(make)), Fiber.await)

/** Settles one message; answers false when the runtime's call threw. */
function applyTo(message: HeraQueueSettleableMessage, settlement: HeraQueueSettlement): boolean {
  try {
    if (settlement.kind === "ack") message.ack()
    else if (settlement.delaySeconds !== undefined) message.retry({ delaySeconds: settlement.delaySeconds })
    else message.retry()
    return true
  } catch {
    return false
  }
}

/**
 * The consumer behind `settle: "message"` and `settle: "group"`. Units run one at a time in arrival
 * order, each in its own fiber, and each is settled from its own exit before the next one starts. workerd acks whatever a
 * resolved handler left unsettled, so every message is settled explicitly: one no unit settled is
 * retried, and when a `retry()` itself throws the whole batch is retried instead.
 */
export function unitConsumer<Env, S extends Schema.Top | undefined, E extends HeraQueueError>(
  spec: HeraQueueMessageSpec<S, Env, E> | HeraQueueGroupSpec<S, Env, E>
): HeraQueueUnitConsumer<Env> {
  const service = spec.service ?? spec.name
  const logger = spec.logger ?? createHeraLogger({ service })

  const consume = async (input: HeraQueueSettleableBatch, env: Env, ctx?: QueueExecutionContext): Promise<void> => {
    const invocation = beginQueueInvocation(spec, env, ctx)
    const messages = [...input.messages]
    const { units, traced } = planUnits(spec, input.queue, messages, env)
    const batchRequestId = sharedRequestId(traced) ?? mintRequestId()
    const unsettled = new Set(messages)
    let retryRefused = false
    let sawDefect = false

    /** Settles the unit's messages, then answers the lines to write about it. */
    const settle = (unit: QueueUnit, exit: Exit.Exit<void, HeraQueueError>) => {
      const refused: Array<string> = []
      let outcome: HeraQueueSettlement = { kind: "ack" }
      let attempts = 0
      for (const message of unit.messages) {
        const settlement = settlementFor(exit, delayFor(spec.retryDelaySeconds, message.attempts))
        unsettled.delete(message)
        if (!applyTo(message, settlement)) {
          refused.push(message.id)
          retryRefused ||= settlement.kind === "retry"
        }
        if (message.attempts >= attempts) {
          attempts = message.attempts
          outcome = settlement
        }
      }
      sawDefect ||= outcome.kind === "retry" && outcome.event === "hera.queue.batch_defect"
      const base = {
        queue: input.queue,
        requestId: unit.requestId ?? batchRequestId,
        messageIds: unit.messages.map((message) => message.id),
        attempts,
      }
      const lines: Array<{ readonly level: "warn" | "error"; readonly msg: string; readonly fields: object }> = []
      if (unit.invalid !== undefined) {
        const { id: messageId, issues } = unit.invalid
        const { queue, requestId } = base
        lines.push({
          level: "error",
          msg: "hera.queue.message_invalid",
          fields: { queue, requestId, messageId, attempts, issues },
        })
      }
      if (outcome.kind === "retry" && !unit.unhandled) {
        lines.push({
          level: outcome.event === "hera.queue.batch_retry" ? "warn" : "error",
          msg: UNIT_EVENTS[outcome.event],
          fields: { ...base, ...outcome.fields },
        })
      }
      if (refused.length > 0) {
        lines.push({
          level: "error",
          msg: "hera.queue.settle_failed",
          fields: { ...base, messageIds: refused, kind: outcome.kind },
        })
      }
      return lines
    }

    const program = Effect.forEach(
      units,
      (unit) =>
        isolated(() => unit.run).pipe(
          Effect.flatMap((exit) => Effect.sync(() => settle(unit, exit))),
          // A logger that fails or throws must not reach the next unit.
          Effect.flatMap((lines) =>
            Effect.forEach(lines, (line) => isolated(() => logger[line.level](line.msg, { ...line.fields })), {
              discard: true,
            })
          ),
          Effect.provide(HeraCtx.layer(queueCtx(service, unit.requestId ?? batchRequestId)))
        ),
      { discard: true }
    ).pipe(Effect.withSpan(spec.name, { kind: "consumer", links: producerLinks(traced) }))

    // hera-allow: raw-effect-run
    const exit = await Effect.runPromiseExit(invocation.provide(program as Effect.Effect<void>))
    if (unsettled.size > 0) {
      const rest = { messages: [...unsettled], run: Effect.void }
      const lines = settle(rest, Exit.isFailure(exit) ? exit : Exit.die(new Error("unsettled")))
      for (const line of lines) {
        await writeLog(invocation, logger, line.level, line.msg, { ...line.fields })
      }
    }
    invocation.end({ defect: sawDefect })
    if (retryRefused) {
      // Resolving now would ack the messages whose retry threw. A throw here rejects the invocation,
      // which redelivers them as well.
      input.retryAll()
    }
  }
  return spec.flow === undefined ? consume : Object.assign(consume, { flow: spec.flow })
}
