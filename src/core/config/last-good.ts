/**
 * The cache behind the Logfire readers (`managedVariables`, `HeraFlags.ofrep`), and the one place
 * that decides whether a failed fetch may be answered with the last good value.
 *
 * Invariants:
 *  - Without `staleIfErrorMs` a failed fetch is settled as the reader's fallback answer inside the
 *    lookup, so the cache holds it as it holds any answer and no `HeraCache.get` span fails.
 *  - With it, the failure stays typed for `HeraCache` to shield, and becomes the fallback answer only
 *    after the cache. `stale` is set on exactly the answers served in place of a failed fetch.
 *  - An outage is one of two literals, so no token, body or error text can travel with it.
 */

import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeHeraCache } from "../cache/index.js"

/** Why a fetch failed: no answer (a transport failure or a timeout), or a refusal (a non-2xx). */
export type HeraSourceOutage = "unreachable" | "rejected"

/** On a reading served in place of a failed fetch: how old the value is, and why the fetch failed. */
export interface HeraStaleRead {
  readonly ageMs: number
  readonly reason: HeraSourceOutage
}

/** The outage an HTTP failure stands for, by the status it carries, if any. */
export const outageOf = (status: number | undefined): HeraSourceOutage =>
  status === undefined ? "unreachable" : "rejected"

export interface LastGood<A> {
  readonly answer: A
  readonly stale?: HeraStaleRead
}

export interface LastGoodCacheOptions<A> {
  readonly ttlMs: number
  readonly maxEntries?: number | undefined
  readonly staleIfErrorMs: number | undefined
  readonly lookup: (key: string) => Effect.Effect<A, HeraSourceOutage>
  /** The answer when the fetch failed and no last good value may stand in. */
  readonly onOutage: (reason: HeraSourceOutage) => A
}

/** Where one read learns that the cache served it stale; each read provides its own cell. */
const CurrentStaleCell = Context.Reference<{ stale: HeraStaleRead | undefined } | undefined>(
  "@sibylline-labs/hera/CurrentStaleCell",
  { defaultValue: () => undefined }
)

/** Builds the cache's read. Synchronous, no I/O; throws `RangeError` for an option out of range. */
export function lastGoodCache<A>(options: LastGoodCacheOptions<A>): (key: string) => Effect.Effect<LastGood<A>> {
  const { ttlMs, maxEntries, staleIfErrorMs, lookup } = options
  const settleOutage = <B>(fetched: Effect.Effect<B, HeraSourceOutage>) =>
    Effect.catch(fetched, (reason) => Effect.succeed(options.onOutage(reason)))

  if (staleIfErrorMs === undefined) {
    const cache = makeHeraCache({ ttlMs, maxEntries, lookup: (key: string) => settleOutage(lookup(key)) })
    return (key) => Effect.map(cache.get(key), (answer) => ({ answer }))
  }

  const cache = makeHeraCache<string, A, HeraSourceOutage>({
    ttlMs,
    maxEntries,
    staleIfErrorMs,
    lookup,
    onStaleServe: ({ ageMs, error }) =>
      Effect.map(Effect.service(CurrentStaleCell), (cell) => {
        if (cell !== undefined && error !== undefined) cell.stale = { ageMs, reason: error }
      }),
  })
  return (key) =>
    Effect.suspend(() => {
      const cell: { stale: HeraStaleRead | undefined } = { stale: undefined }
      return settleOutage(cache.get(key)).pipe(
        Effect.provide(Layer.succeed(CurrentStaleCell, cell)),
        Effect.map((answer) => (cell.stale === undefined ? { answer } : { answer, stale: cell.stale }))
      )
    })
}
