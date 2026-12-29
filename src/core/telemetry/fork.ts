import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import * as Tracer from "effect/Tracer"
import { CurrentTelemetryCapture } from "./capture.js"
import { beginHooked, exitIsDefect } from "./hook.js"
import { leaveLoggers } from "./loggers.js"
import { ambientTraceparent } from "./traceparent.js"
import type { HeraTelemetryHook } from "./types.js"

/**
 * `effect` without the calling invocation's tracer and log capture, under the loggers its caller had
 * installed. That invocation ends before the fork does, so a line or span the fork left there would
 * never export.
 */
function leaveInvocation<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.updateContext(effect, (context: Context.Context<R>) => {
    const outside = Context.omit(Tracer.Tracer, CurrentTelemetryCapture)(context) as Context.Context<R>
    return Context.add(outside, Logger.CurrentLoggers, leaveLoggers(Context.get(context, Logger.CurrentLoggers)))
  })
}

/**
 * Forks `effect` as background work of the current invocation: its own `internal` invocation
 * `name`, inside a span of that name, parented to the fiber's span, so it follows that span's
 * sampling. A defect or an interruption promotes it.
 *
 * `hook.waitUntil` is called once, before this returns, with a promise that settles after the
 * fork's own exports, so nothing calls `waitUntil` after the response. The fork outlives its caller
 * and never fails it. It keeps the caller's context (log correlation, services); a `Scope` it needs
 * must be its own, because the caller's closes first.
 */
export function forkInvocation<A, E, R>(
  hook: HeraTelemetryHook,
  name: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<void, never, R> {
  const fork = Effect.withFiber<void, never, R>((caller) => {
    const exports: Array<Promise<unknown>> = []
    const invocation = beginHooked(
      { telemetry: hook.telemetry, waitUntil: (promise) => void exports.push(promise) },
      { name, source: "internal", traceparent: ambientTraceparent(caller) }
    )
    const work = invocation.provide(Effect.withSpan(effect, name))
    const isolated = caller.getRef(CurrentTelemetryCapture) === undefined ? work : leaveInvocation(work)
    return Effect.map(Effect.forkDetach(isolated), (fiber) => {
      hook.waitUntil(
        new Promise<void>((resolve) => {
          fiber.addObserver((exit) => {
            invocation.end({ defect: exitIsDefect(exit) })
            void Promise.all(exports).then(() => resolve())
          })
        })
      )
    })
  })
  // An interruption between the fork and its `waitUntil` would leave the work unheld.
  return Effect.uninterruptible(fork)
}
