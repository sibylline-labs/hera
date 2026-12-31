import { makeTokenBucket } from "./bucket.js"
import { makeKeyedBuckets } from "./keyed.js"
import { makeMemoryRateLimiter } from "./memory.js"
import { rateLimitedAfter } from "./refusal.js"

/**
 * The runtime-free members of `HeraRateLimit`, importable outside workerd. Every limiter refuses
 * with `rate_limited` (429) and a `retryAfter` of at least one whole second.
 *
 * - `bucket(limit)`: the pure `refill` / `waitMs` / `take` / `give` / `drained` arithmetic.
 * - `memory(limit)`: one in-memory bucket timed by the Effect `Clock`.
 * - `keyed(limit, { maxKeys })`: a map of in-memory buckets by key, capped at `maxKeys` keys,
 *   reclaiming buckets that have refilled to capacity.
 * - `refusal(waitMs)`: the refusal every limiter raises.
 *
 * `/server` exports the same namespace with `sqlStore` and `binding` added.
 */
export const HeraRateLimit = {
  bucket: makeTokenBucket,
  memory: makeMemoryRateLimiter,
  keyed: makeKeyedBuckets,
  refusal: rateLimitedAfter,
} as const
