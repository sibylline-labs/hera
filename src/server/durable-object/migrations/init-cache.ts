/**
 * Caches a Durable Object's "storage is initialised" answer, so a hot object stops scanning
 * `sqlite_master` on every transaction and read.
 *
 * Invariants:
 *  - Only `true` is cached. An uninitialised object probes on every call, so its first write
 *    still initialises.
 *  - `ctx.storage.deleteAll()`, from any caller, clears the cache when it is called and again when
 *    it settles: the method is wrapped on the object's own storage at construction.
 *  - A `true` probe taken in the same synchronous turn as an initialisation is not cached: the
 *    `transactionSync` holding it may still roll back. A synchronous transaction cannot span a
 *    microtask, so the mark clears on the next microtask, when that transaction has settled.
 *  - Wrapping `deleteAll` touches no storage and does no I/O.
 */
export interface HeraInitializedCache {
  readonly isInitialized: () => boolean
  /** Call just before applying an initialisation; holds caching until its transaction settles. */
  readonly noteInitialization: () => void
}

export function createInitializedCache(
  storage: DurableObjectStorage,
  probe: () => boolean
): HeraInitializedCache {
  let known = false
  let fresh = false

  const deleteAll = storage.deleteAll.bind(storage)
  storage.deleteAll = (options) => {
    known = false
    return deleteAll(options).finally(() => {
      known = false
    })
  }

  return {
    isInitialized: () => {
      if (known) return true
      const initialized = probe()
      if (initialized && !fresh) known = true
      return initialized
    },
    noteInitialization: () => {
      known = false
      if (fresh) return
      fresh = true
      queueMicrotask(() => {
        fresh = false
      })
    },
  }
}
