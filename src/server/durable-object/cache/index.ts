import { HERA_DURABLE_CACHE_DEFAULT_MAX_ENTRIES, makeHeraDurableCache } from "./durable-cache.js"
import { HERA_CACHE_STORE_FAILED, makeTieredCache } from "./tiered.js"

export * from "./durable-cache.js"
export * from "./tiered.js"

/** `HeraDurableCache` namespace: cached successes in a Durable Object's SQLite, alone (`make`) or
 *  behind an in-memory `HeraCache` (`tiered`). */
export const HeraDurableCache = {
  make: makeHeraDurableCache,
  tiered: makeTieredCache,
  DEFAULT_MAX_ENTRIES: HERA_DURABLE_CACHE_DEFAULT_MAX_ENTRIES,
  STORE_FAILED_EVENT: HERA_CACHE_STORE_FAILED,
} as const
