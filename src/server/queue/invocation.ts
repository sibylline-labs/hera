import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Tracer from "effect/Tracer"
import type { HeraCtxShape } from "../../core/context/index.js"
import type { HeraLogger } from "../../core/logger/index.js"
import { RequestId } from "../../core/schema/index.js"
import { beginHooked } from "../../core/telemetry/hook.js"
import type { HeraTelemetry, HeraTelemetryInvocation } from "../../core/telemetry/types.js"
import { parseTraceparent } from "../rpc/trace-context.js"
import type { HeraQueueMessageTrace } from "./types.js"

/** The part of the Worker's `ExecutionContext` a queue consumer uses. */
export interface QueueExecutionContext {
  readonly waitUntil: (promise: Promise<unknown>) => void
}

/** Opens the batch's telemetry invocation, or a no-op one without `telemetry` or `ctx`. */
export function beginQueueInvocation<Env>(
  spec: {
    readonly name: string
    readonly telemetry?: HeraTelemetry | ((env: Env) => HeraTelemetry | undefined) | undefined
  },
  env: Env,
  ctx: QueueExecutionContext | undefined
): HeraTelemetryInvocation {
  const telemetry = typeof spec.telemetry === "function" ? spec.telemetry(env) : spec.telemetry
  return beginHooked(
    telemetry === undefined || ctx === undefined ? undefined : { telemetry, waitUntil: (p) => ctx.waitUntil(p) },
    { name: spec.name, source: "internal" }
  )
}

/** Writes one line; a throwing sink is swallowed so it can never skip settlement or reject. */
export async function writeLog(
  invocation: HeraTelemetryInvocation,
  logger: HeraLogger,
  level: "warn" | "error",
  msg: string,
  fields: Readonly<Record<string, unknown>>
): Promise<void> {
  try {
    // hera-allow: raw-effect-run
    await Effect.runPromise(invocation.provide(logger[level](msg, fields)))
  } catch {
    // A log sink failure must not change how the batch settles.
  }
}

/** One link per traced message, to the producer span that enqueued it. */
export function producerLinks(
  messages: ReadonlyArray<{ readonly id: string; readonly traceparent?: string | undefined }>
): ReadonlyArray<Tracer.SpanLink> {
  const links: Array<Tracer.SpanLink> = []
  for (const message of messages) {
    const span = parseTraceparent(message.traceparent)
    if (span !== undefined) {
      links.push({ span, attributes: { "messaging.message.id": message.id } })
    }
  }
  return links
}

/** The producers' request id when every traced message carries the same one. */
export function sharedRequestId(
  messages: ReadonlyArray<Pick<HeraQueueMessageTrace, "requestId">>
): RequestId | undefined {
  const ids = new Set(messages.flatMap((m) => (m.requestId !== undefined ? [m.requestId] : [])))
  const [only] = ids
  return ids.size === 1 && RequestId.is(only) ? only : undefined
}

/** The `HeraCtx` a queue handler runs under. */
export function queueCtx(service: string, requestId: RequestId): HeraCtxShape {
  return { requestId, actorId: Option.none(), orgId: Option.none(), service }
}
