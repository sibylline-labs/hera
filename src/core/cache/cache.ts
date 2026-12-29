import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as MutableHashMap from "effect/MutableHashMap"
import * as Option from "effect/Option"
import { fn } from "../fn/index.js"
import type {
  HeraCacheGetOptions,
  HeraCacheInstance,
  HeraCacheOptions,
  HeraCacheStaleServe,
  HeraCacheStored,
} from "./types.js"
import { resolveWindows } from "./windows.js"

/**
 * `HeraCache.make`: a keyed TTL cache held in memory, one per isolate, holding settled answers only.
 *
 * Invariants:
 *  - The cache holds an answer only once its lookup has settled, stamped by the Effect `Clock`. No
 *    fiber, deferred or promise is held, so one `get` never waits on another caller's work: on
 *    workerd each request is its own I/O context, and a request that waits on work another request
 *    started is cancelled by the runtime as hung.
 *  - A miss runs `lookup` in the caller's own fiber. Concurrent misses on one key each look up; the
 *    last to settle is held. A hit within the TTL runs no lookup.
 *  - A success is held for `ttlMs`, a typed failure for `negativeTtlMs` (default `ttlMs`; `0` holds
 *    none), each from when its lookup settled. A defect or an interruption is never held.
 *  - With `staleMs` or `staleIfErrorMs`, the last success stays beside a later failure for as long as
 *    a window can answer it. While that failure is held, the success is answered with no lookup and
 *    no refresh. A defect or an interruption always reaches the caller.
 *  - A refresh is handed to the caller's scheduler and nobody waits on it. Its entry carries the time
 *    until which no other is scheduled, so a refresh that dies with its request is tried again.
 *  - At most `maxEntries` entries; a hit refreshes recency, and an insert past the cap evicts the
 *    least recently used.
 *  - A lookup is a function of its key alone: it requires no service (`R` is `never`), because a held
 *    answer is served to every later caller. Put a tenant in the key.
 *  - Keys compare as `effect/Equal` does: by value for strings and numbers, by reference for plain
 *    objects. The cache does no I/O beyond `lookup` and `store`.
 */

/** The cap when `maxEntries` is not given, so a per-isolate cache is never unbounded. */
export const HERA_CACHE_DEFAULT_MAX_ENTRIES = 10_000

/** How long a scheduled refresh holds off the next one: what `waitUntil` allows after a response. */
const REFRESH_LEASE_MS = 30_000

interface HeldFailure<E> {
  readonly exit: Exit.Exit<never, E>
  readonly error: E
  readonly until: number
}

interface Entry<V, E> {
  readonly success: HeraCacheStored<V> | undefined
  readonly failure: HeldFailure<E> | undefined
  refreshingUntil: number
}

/** The typed failure of a cause that is only that; `None` when it holds a defect or an interruption. */
const typedError = <E>(cause: Cause.Cause<E>): Option.Option<E> =>
  Cause.hasDies(cause) || Cause.hasInterrupts(cause) ? Option.none() : Cause.findErrorOption(cause)

/** Builds the cache. Synchronous; throws `RangeError` for an option out of range. */
export function makeHeraCache<K = unknown, V = unknown, E = never>(
  options: Omit<HeraCacheOptions<K, V, E>, "lookup"> & {
    readonly lookup: (key: [NoInfer<K>] extends [never] ? unknown : NoInfer<K>) => Effect.Effect<V, E>
  }
): HeraCacheInstance<[K] extends [never] ? unknown : K, V, E>
export function makeHeraCache<K, V, E = never>(options: HeraCacheOptions<K, V, E>): HeraCacheInstance<K, V, E>
export function makeHeraCache<K, V, E = never>(options: HeraCacheOptions<K, V, E>): HeraCacheInstance<K, V, E> {
  const { ttlMs, staleMs, staleIfErrorMs, store } = options
  const negativeTtlMs = options.negativeTtlMs ?? ttlMs
  const maxEntries = options.maxEntries ?? HERA_CACHE_DEFAULT_MAX_ENTRIES
  const windows = resolveWindows({ ttlMs, negativeTtlMs, maxEntries, staleMs, staleIfErrorMs })

  // Insertion order is recency order: a hit re-inserts its key, so the first key is the least recent.
  const held = MutableHashMap.empty<K, Entry<V, E>>()

  const put = (key: K, entry: Entry<V, E>): Entry<V, E> => {
    MutableHashMap.remove(held, key)
    MutableHashMap.set(held, key, entry)
    for (const [oldest] of held) {
      if (MutableHashMap.size(held) <= maxEntries) break
      MutableHashMap.remove(held, oldest)
    }
    return entry
  }

  /** `key`'s entry as the most recent one, or nothing once no window can answer it. */
  const recall = (key: K, now: number): Entry<V, E> | undefined => {
    const entry = Option.getOrUndefined(MutableHashMap.get(held, key))
    if (entry === undefined) return undefined
    MutableHashMap.remove(held, key)
    const answers =
      (entry.failure !== undefined && entry.failure.until > now) ||
      (entry.success !== undefined && windows.retains(now - entry.success.storedAt))
    return answers ? put(key, entry) : undefined
  }

  /**
   * Holds a settled lookup, and answers the success that shields it when it failed with `E`. That
   * success is read now, not when the lookup began, so one invalidated meanwhile is not answered.
   */
  const settle = (key: K, exit: Exit.Exit<V, E>, now: number): HeraCacheStaleServe<K, E> & { readonly value: V } | undefined => {
    if (Exit.isSuccess(exit)) {
      put(key, { success: { value: exit.value, storedAt: now }, failure: undefined, refreshingUntil: 0 })
      return undefined
    }
    const error = typedError(exit.cause)
    if (Option.isNone(error)) return undefined
    const before = Option.getOrUndefined(MutableHashMap.get(held, key))
    const success = windows.servesStale ? before?.success : undefined
    if (negativeTtlMs > 0) {
      const failure = { exit: Exit.failCause(exit.cause), error: error.value, until: now + negativeTtlMs }
      put(key, { success, failure, refreshingUntil: 0 })
    } else if (before !== undefined) {
      before.refreshingUntil = 0
    }
    if (success === undefined || !windows.shields(now - success.storedAt)) return undefined
    return { key, value: success.value, ageMs: now - success.storedAt, reason: "error", error: error.value }
  }

  /** Looks `key` up in the calling fiber and holds the answer in both tiers. */
  const lookUp = (key: K) =>
    Effect.flatMap(Effect.exit(options.lookup(key)), (exit) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const shield = settle(key, exit, now)
        const stored = store !== undefined && Exit.isSuccess(exit) ? store.set(key, { value: exit.value, storedAt: now }) : Effect.void
        return Effect.as(stored, { exit, shield })
      })
    )

  /** A typed failure ends here, held by `settle`; a defect fails the task, for its scheduler to report. */
  const refresh = fn("HeraCache.refresh")(function* (key: K) {
    const { exit } = yield* lookUp(key)
    if (Exit.isFailure(exit) && Option.isNone(typedError(exit.cause))) {
      return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
    }
  })

  const restore = fn("HeraCache.restore")(function* (key: K, from: NonNullable<typeof store>) {
    const stored = yield* from.get(key)
    const now = yield* Clock.currentTimeMillis
    // An answer another caller settled during the read is newer than the stored one.
    const current = recall(key, now)
    if (current !== undefined) return current
    if (Option.isNone(stored) || !windows.retains(now - stored.value.storedAt)) return undefined
    return put(key, { success: stored.value, failure: undefined, refreshingUntil: 0 })
  })

  const serveStale = ({ value, ...info }: HeraCacheStaleServe<K, E> & { readonly value: V }) =>
    Effect.as(options.onStaleServe?.(info) ?? Effect.void, value)

  return {
    get: fn("HeraCache.get")(function* (key: K, call?: HeraCacheGetOptions) {
      const recalled = recall(key, yield* Clock.currentTimeMillis)
      const entry = recalled ?? (store === undefined ? undefined : yield* restore(key, store))
      if (entry !== undefined) {
        const now = yield* Clock.currentTimeMillis
        const { success } = entry
        const ageMs = success === undefined ? Number.POSITIVE_INFINITY : now - success.storedAt
        if (success !== undefined && windows.isFresh(ageMs)) return success.value
        const failure = entry.failure !== undefined && entry.failure.until > now ? entry.failure : undefined
        const scheduleRefresh = call?.scheduleRefresh ?? options.scheduleRefresh
        if (success !== undefined && scheduleRefresh !== undefined && windows.revalidates(ageMs)) {
          if (failure === undefined && entry.refreshingUntil <= now) {
            // Marked first: a scheduler may run the task at once, and its answer replaces this entry.
            entry.refreshingUntil = now + REFRESH_LEASE_MS
            scheduleRefresh(Effect.provideContext(refresh(key), yield* Effect.context<never>()))
          }
          const cause = failure === undefined ? {} : { error: failure.error }
          return yield* serveStale({ key, value: success.value, ageMs, reason: "swr", ...cause })
        }
        if (failure !== undefined) {
          if (success === undefined || !windows.shields(ageMs)) return yield* failure.exit
          return yield* serveStale({ key, value: success.value, ageMs, reason: "error", error: failure.error })
        }
      }
      const { exit, shield } = yield* lookUp(key)
      return shield === undefined ? yield* exit : yield* serveStale(shield)
    }),
    invalidate: fn("HeraCache.invalidate")(function* (key: K) {
      MutableHashMap.remove(held, key)
      if (store !== undefined) yield* store.delete(key)
    }),
    clear: fn("HeraCache.clear")(function* () {
      MutableHashMap.clear(held)
      if (store !== undefined) yield* store.clear()
    }),
  }
}
