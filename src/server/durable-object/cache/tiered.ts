import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import {
  type HeraCacheInstance,
  type HeraCacheOptions,
  type HeraCacheStore,
  makeHeraCache,
} from "../../../core/cache/index.js"
import { HeraLoggerService } from "../../../core/logger/index.js"
import type { HeraSqlError } from "../types.js"
import { type HeraDurableCacheDb, makeHeraDurableCache } from "./durable-cache.js"

/** The stable message, and the `event`, of the line a failed storage read or write logs. */
export const HERA_CACHE_STORE_FAILED = "hera.cache.store_failed"

export interface HeraTieredCacheOptions<K extends string, V, E> extends Omit<HeraCacheOptions<K, V, E>, "store"> {
  readonly db: HeraDurableCacheDb
  /** Separates this cache's keys from others in the object. Build one cache per namespace. */
  readonly namespace: string
  /** Encodes a value to JSON and decodes it back; it may not require a service. */
  readonly schema: Schema.Codec<V, unknown>
  /** The most rows kept in storage (default `HERA_DURABLE_CACHE_DEFAULT_MAX_ENTRIES`); `maxEntries` caps memory. */
  readonly durableMaxEntries?: number | undefined
}

const warnStoreFailed = (namespace: string, operation: "get" | "set", error: HeraSqlError): Effect.Effect<void> => {
  const fields = { event: HERA_CACHE_STORE_FAILED, namespace, operation, reason: error.reason }
  return Effect.flatMap(Effect.serviceOption(HeraLoggerService), (logger) =>
    Option.isSome(logger)
      ? logger.value.warn(HERA_CACHE_STORE_FAILED, fields)
      : Effect.annotateLogs(Effect.logWarning(HERA_CACHE_STORE_FAILED), fields)
  )
}

/**
 * A `HeraCache` whose successes are also kept in the object's SQLite, for as long as its longest window.
 * A new isolate reads them back with their true age, so a value fetched before an eviction is still fresh,
 * stale or a shield exactly as it would have been in memory. Failures stay in memory.
 *
 * A storage read or write that fails is logged and the lookup still answers. `invalidate` and `clear`
 * die on a storage failure: a row left behind would come back after the next eviction.
 */
export function makeTieredCache<K extends string, V, E = never>(
  options: HeraTieredCacheOptions<K, V, E>
): HeraCacheInstance<K, V, E> {
  const { db, namespace, schema, durableMaxEntries, ...cache } = options
  const durable = makeHeraDurableCache({
    db,
    namespace,
    schema,
    ttlMs: Math.max(cache.ttlMs, cache.staleMs ?? 0, cache.staleIfErrorMs ?? 0),
    maxEntries: durableMaxEntries,
  })
  const store: HeraCacheStore<K, V> = {
    get: (key) =>
      Effect.catch(durable.get(key), (error) => Effect.as(warnStoreFailed(namespace, "get", error), Option.none())),
    set: (key, { value, storedAt }) =>
      Effect.catch(durable.set(key, value, storedAt), (error) => warnStoreFailed(namespace, "set", error)),
    delete: (key) => Effect.orDie(durable.delete(key)),
    clear: () => Effect.orDie(durable.clear()),
  }
  return makeHeraCache<K, V, E>({ ...cache, store })
}
