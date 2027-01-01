/**
 * `HeraOidc.makeKeySets`: key sets looked up by name and held in one isolate.
 *
 * Invariants:
 *  - A key the held set lacks is looked up again, no sooner than `againAfterMs` after the last look. The
 *    time is claimed before the lookup starts, so a burst of made-up `kid`s makes one.
 *  - The held set is replaced only by one that was read. A lookup that fails leaves it, so an outage of
 *    the key host and a made-up `kid` together do not refuse good tokens.
 *  - Nothing waits on another request's lookup.
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import { HeraCache } from "../cache/index.js"
import { fn } from "../fn/index.js"
import { type HeldKeys, holdKeys } from "./oidc.js"
import type { HeraOidcKeySets, HeraOidcKeySetsOptions, HeraOidcRefusal, HeraOidcRules } from "./oidc-types.js"

interface Held {
  keys: HeldKeys
  againAt: number
}

/** Throws `RangeError` for an `againAfterMs` that would let every unknown key cause a lookup. */
export function makeKeySets<E>(options: HeraOidcKeySetsOptions<E>): HeraOidcKeySets<E> {
  const { lookup, ttlMs, againAfterMs, maxEntries } = options
  if (!Number.isFinite(againAfterMs) || againAfterMs <= 0) {
    throw new RangeError("HeraOidc: againAfterMs must be a positive number")
  }
  const read = (name: string) => Effect.flatMap(lookup(name), holdKeys)
  const sets = HeraCache.make<string, Held, E | "refused">({
    ttlMs,
    negativeTtlMs: 0,
    maxEntries,
    lookup: (name) =>
      Effect.zipWith(read(name), Clock.currentTimeMillis, (keys, now) => ({ keys, againAt: now + againAfterMs })),
  })

  const check = fn("HeraOidc.check")(function* <S extends Schema.ConstraintDecoder<unknown>>(
    name: string,
    token: string,
    rules: HeraOidcRules<S>
  ) {
    const held = yield* sets.get(name)
    const first = yield* Effect.result(held.keys.verify(token, rules))
    if (Result.isSuccess(first)) return first.success
    const now = yield* Clock.currentTimeMillis
    if (first.failure !== "unknown_key" || now < held.againAt) {
      return yield* Effect.fail<HeraOidcRefusal | E>(first.failure)
    }
    held.againAt = now + againAfterMs
    held.keys = yield* read(name)
    return yield* held.keys.verify(token, rules)
  })
  return { check }
}
