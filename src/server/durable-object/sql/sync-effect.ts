import * as Effect from "effect/Effect"
import {
  type ExtractSyncYieldError,
  type HeraSqlError,
  type SyncEffect,
  SyncEffectTypeId,
  type SyncYieldable,
} from "../types.js"

export function brandSyncEffect<A, E = never, R = never>(
  effect: Effect.Effect<A, E, R>
): SyncEffect<A, E, R> {
  try {
    Object.defineProperty(effect, SyncEffectTypeId, {
      value: SyncEffectTypeId,
      enumerable: false,
      configurable: true,
    })
  } catch {
    // Frozen Effect primitives still carry the compile-time SyncEffect brand.
  }
  return effect as SyncEffect<A, E, R>
}

/**
 * Combinators for constructing synchronous Effects inside `ctx.db.transactSync`
 * and `ctx.db.transactWithOutbox`.
 */
export const SyncTx = {
  succeed<A>(value: A): SyncEffect<A> {
    return brandSyncEffect(Effect.succeed(value))
  },

  fail<E>(error: E): SyncEffect<never, E> {
    return brandSyncEffect(Effect.fail(error))
  },

  die(defect: unknown): SyncEffect<never> {
    return brandSyncEffect(Effect.die(defect))
  },

  sync<A>(evaluate: () => A): SyncEffect<A> {
    return brandSyncEffect(Effect.sync(evaluate))
  },

  try<A, E = HeraSqlError>(options: {
    readonly try: () => A
    readonly catch: (error: unknown) => E
  }): SyncEffect<A, E> {
    return brandSyncEffect(Effect.try({ try: options.try, catch: options.catch }))
  },

  gen<Eff extends SyncYieldable<any, any>, AEff>(
    body: () => Generator<Eff, AEff, never>
  ): SyncEffect<AEff, ExtractSyncYieldError<Eff>> {
    return brandSyncEffect(
      Effect.gen(
        body as unknown as () => Generator<
          Effect.Effect<any, any, never>,
          AEff,
          never
        >
      )
    )
  },

  map<A, B, E>(
    self: SyncEffect<A, E>,
    f: (value: A) => B
  ): SyncEffect<B, E> {
    return brandSyncEffect(Effect.map(self, f))
  },

  flatMap<A, B, E1, E2>(
    self: SyncEffect<A, E1>,
    f: (value: A) => SyncEffect<B, E2>
  ): SyncEffect<B, E1 | E2> {
    return brandSyncEffect(Effect.flatMap(self, f))
  },
} as const
