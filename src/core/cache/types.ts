import type * as Effect from "effect/Effect"
import type * as Option from "effect/Option"

/**
 * Runs a refresh the caller does not wait for. It must keep the runtime alive until the task ends: on
 * Workers, `(task) => ctx.waitUntil(Effect.runPromise(task))`. The task carries the context of the
 * `get` that scheduled it, so it reads that caller's `Clock` and span.
 */
export type HeraCacheScheduleRefresh = (task: Effect.Effect<void>) => void

/** One answer served after `ttlMs`. */
export interface HeraCacheStaleServe<K, E> {
  readonly key: K
  /** How long ago the served value's lookup settled. */
  readonly ageMs: number
  /** `swr`: inside `staleMs`. `error`: a failed lookup shielded by `staleIfErrorMs`. */
  readonly reason: "swr" | "error"
  /** The typed failure behind the serve: always on `error`, and on `swr` while a failed refresh is held. */
  readonly error?: E
}

/** A cached success and when its lookup settled, by the Effect `Clock`. */
export interface HeraCacheStored<V> {
  readonly value: V
  readonly storedAt: number
}

/**
 * A slower tier behind the in-memory one, holding successes only. The cache reads it when it holds
 * nothing for a key, and ages what it answers from `storedAt`. It answers `None` for what it cannot read.
 */
export interface HeraCacheStore<K, V> {
  readonly get: (key: K) => Effect.Effect<Option.Option<HeraCacheStored<V>>>
  readonly set: (key: K, stored: HeraCacheStored<V>) => Effect.Effect<void>
  readonly delete: (key: K) => Effect.Effect<void>
  readonly clear: () => Effect.Effect<void>
}

export interface HeraCacheOptions<K, V, E> {
  /** How long a value is held, in ms: a positive finite number. */
  readonly ttlMs: number
  /** How long a typed failure is held, in ms (default `ttlMs`; `0` holds none). */
  readonly negativeTtlMs?: number | undefined
  /** The most entries held at once: a positive safe integer (default
   *  `HERA_CACHE_DEFAULT_MAX_ENTRIES`). */
  readonly maxEntries?: number | undefined
  /** Until this age (`>= ttlMs`) a success is answered at once and refreshed through
   *  `scheduleRefresh`. A call with no scheduler looks up in the foreground. */
  readonly staleMs?: number | undefined
  /** Until this age (`>= ttlMs`) a success is answered when a lookup fails with `E`. A defect or an
   *  interruption is never shielded. Never set it on a check that grants access. */
  readonly staleIfErrorMs?: number | undefined
  /** Runs refreshes for every call that passes no scheduler of its own. */
  readonly scheduleRefresh?: HeraCacheScheduleRefresh | undefined
  /** Runs in the caller's fiber before each stale answer, to log or count it. */
  readonly onStaleServe?: ((info: HeraCacheStaleServe<K, E>) => Effect.Effect<void>) | undefined
  /** A slower tier behind this one, such as a Durable Object's SQLite. */
  readonly store?: HeraCacheStore<K, V> | undefined
  /** Answers a key on a miss, in the caller's fiber. It may fail with `E`; it may not require a service. */
  readonly lookup: (key: K) => Effect.Effect<V, E>
}

export interface HeraCacheGetOptions {
  /** This call's scheduler, before the cache's own: a Worker's `ctx` belongs to one request. */
  readonly scheduleRefresh?: HeraCacheScheduleRefresh | undefined
}

/** The cache `HeraCache.make` returns. */
export interface HeraCacheInstance<K, V, E> {
  /** `key`'s held answer, or the caller's own lookup of it. */
  readonly get: (key: K, options?: HeraCacheGetOptions) => Effect.Effect<V, E>
  /** Drops `key`; a lookup already running still answers its caller and is held when it settles. */
  readonly invalidate: (key: K) => Effect.Effect<void>
  /** Drops every key. */
  readonly clear: () => Effect.Effect<void>
}
