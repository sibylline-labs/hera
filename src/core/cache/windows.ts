/** The ages at which a cached success may still be answered. */
export interface CacheWindows {
  readonly isFresh: (ageMs: number) => boolean
  /** Old, but answered at once while a refresh runs. */
  readonly revalidates: (ageMs: number) => boolean
  /** Old, but answered in place of a typed failure. */
  readonly shields: (ageMs: number) => boolean
  /** Still answerable by some window. */
  readonly retains: (ageMs: number) => boolean
  /** Whether any window reaches past the TTL's rules, so a failure must not evict a success. */
  readonly servesStale: boolean
}

export interface CacheLimits {
  readonly ttlMs: number
  readonly negativeTtlMs: number
  readonly maxEntries: number
  readonly staleMs: number | undefined
  readonly staleIfErrorMs: number | undefined
}

export function assertPositiveMs(owner: string, name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${owner}: ${name} must be a positive finite number`)
  }
}

export function assertMaxEntries(owner: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${owner}: maxEntries must be a positive safe integer`)
  }
}

function assertWindow(name: string, value: number | undefined, ttlMs: number): void {
  if (value !== undefined && (!Number.isFinite(value) || value < ttlMs)) {
    throw new RangeError(`HeraCache: ${name} must be a finite number >= ttlMs`)
  }
}

/** Checks a cache's limits, throwing `RangeError`, and answers its windows. */
export function resolveWindows(limits: CacheLimits): CacheWindows {
  const { ttlMs, negativeTtlMs, maxEntries, staleMs, staleIfErrorMs } = limits
  assertPositiveMs("HeraCache", "ttlMs", ttlMs)
  if (!Number.isFinite(negativeTtlMs) || negativeTtlMs < 0) {
    throw new RangeError("HeraCache: negativeTtlMs must be a finite number >= 0")
  }
  assertMaxEntries("HeraCache", maxEntries)
  assertWindow("staleMs", staleMs, ttlMs)
  assertWindow("staleIfErrorMs", staleIfErrorMs, ttlMs)

  const isFresh = (ageMs: number) => ageMs < ttlMs
  const revalidates = (ageMs: number) => staleMs !== undefined && ageMs <= staleMs
  const shields = (ageMs: number) => staleIfErrorMs !== undefined && ageMs <= staleIfErrorMs
  return {
    isFresh,
    revalidates,
    shields,
    retains: (ageMs) => isFresh(ageMs) || revalidates(ageMs) || shields(ageMs),
    servesStale: staleMs !== undefined || staleIfErrorMs !== undefined,
  }
}
