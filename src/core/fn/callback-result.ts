import * as Effect from "effect/Effect"

/**
 * Whether a callback answered a promise. A Workers RPC promise is a callable proxy: no `Promise`
 * instance, and it has every property, so `Effect.isEffect` answers true for it. No Effect has a
 * `then`, so `then` is what tells them apart.
 */
export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as Partial<PromiseLike<unknown>> | null | undefined)?.then === "function"
}

/** `Effect.isEffect` for a callback's answer: false for a Workers RPC promise. */
export function isEffectResult(value: unknown): value is Effect.Effect<unknown, unknown, unknown> {
  return !isThenable(value) && Effect.isEffect(value)
}

/** Lift a callback's answer (an Effect, a promise or a plain value) into an Effect. */
export function liftCallbackResult<A>(
  result: Effect.Effect<A, unknown, never> | Promise<A> | A
): Effect.Effect<A, unknown, never> {
  if (isThenable(result)) {
    return Effect.tryPromise({ try: () => result as Promise<A>, catch: (err) => err })
  }
  return Effect.isEffect(result) ? (result as Effect.Effect<A, unknown, never>) : Effect.succeed(result as A)
}

/** Call a callback and lift its answer; a synchronous throw fails with what was thrown. */
export function runCallback<A>(
  run: () => Effect.Effect<A, unknown, never> | Promise<A> | A
): Effect.Effect<A, unknown, never> {
  return Effect.suspend(() => {
    try {
      return liftCallbackResult(run())
    } catch (err) {
      return Effect.fail(err)
    }
  })
}
