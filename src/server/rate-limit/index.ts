import { HeraRateLimit as coreRateLimit } from "../../core/rate-limit/index.js"
import { binding } from "./binding.js"
import { sqlStore } from "./sql-store.js"

export {
  HERA_RATE_LIMIT_BINDING_UNAVAILABLE,
  type HeraRateLimitBinding,
  type HeraRateLimitBindingOptions,
} from "./binding.js"
export {
  HERA_RATE_LIMIT_TABLE,
  type HeraSqlRateLimitOptions,
} from "./sql-store.js"

/**
 * Token-bucket rate limiting. Every limiter refuses with `rate_limited` (429) and a
 * `retryAfter` of at least one whole second.
 *
 * - `bucket`, `memory`, `keyed`, `refusal`: the runtime-free members `/core` also exports.
 * - `sqlStore(tx, key, { ...limit, now })`: a bucket row in a tenant object's SQLite, spent inside
 *   `transactSync`; it survives eviction.
 * - `binding(env.X, key, options?)`: a Cloudflare `RateLimit` binding that fails open, or closed
 *   with `onUnavailable: "refuse"`.
 */
export const HeraRateLimit = {
  ...coreRateLimit,
  sqlStore,
  binding,
} as const
