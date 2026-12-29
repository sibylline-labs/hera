import { createHold } from "./hold.js"
import type { HeraStorageInitializer } from "./migrations/lazy-init.js"
import type { HeraDoorWithin } from "./door.js"
import { HeraSqlError } from "./types.js"

/**
 * What a door does to the object's storage.
 *  - `uninitialized`: a non-creating door. On an object with no storage, or a purged one, it answers
 *    this and the body never runs, so no table is created.
 *  - `creates`: a creating door, whose first write may initialise storage under
 *    `storageCreation: "creating-doors"`.
 */
export type HeraDoorStorage<U> =
  | { readonly uninitialized: () => U; readonly creates?: never }
  | { readonly creates: true; readonly uninitialized?: never }

export interface HeraStorageCreationOptions {
  /**
   * Which writes may initialise storage. `"any-write"` (default): the first write, whoever makes it.
   * `"creating-doors"`: only a write made while a door marked `{ creates: true }` runs; any other
   * first write fails with `HeraSqlError` and creates nothing.
   */
  readonly storageCreation?: "any-write" | "creating-doors" | undefined
}

/** The storage side of an object's doors. */
export interface DoorStorage {
  /** `init`, refusing to initialise outside a creating door when the class asked for that. */
  readonly init: HeraStorageInitializer
  readonly body: <A, U>(
    storage: HeraDoorStorage<U | Promise<U>> | undefined,
    body: (within: HeraDoorWithin) => Promise<A>
  ) => (within: HeraDoorWithin) => Promise<A | U>
  /** {@link DoorStorage.body} for a synchronous door. */
  readonly bodySync: <A, U>(
    storage: HeraDoorStorage<U> | undefined,
    body: (within: HeraDoorWithin) => A
  ) => (within: HeraDoorWithin) => A | U
}

function guardInitToCreatingDoors(init: HeraStorageInitializer, isCreating: () => boolean): HeraStorageInitializer {
  const refuseUndeclared = (): void => {
    if (!isCreating() && !init.isInitialized()) {
      throw new HeraSqlError({
        operation: "initialize",
        reason: "Storage is not initialised and no creating door is running; not initialising",
      })
    }
  }
  return {
    isInitialized: init.isInitialized,
    ensureInline: () => {
      refuseUndeclared()
      init.ensureInline()
    },
    ensure: () => {
      refuseUndeclared()
      init.ensure()
    },
  }
}

/**
 * Builds an object's {@link DoorStorage}. The creating mark is held for the object, not the call:
 * while a creating door is in flight, any write on the object may initialise it.
 */
export function createDoorStorage(options: {
  readonly init: HeraStorageInitializer
  readonly creation: HeraStorageCreationOptions["storageCreation"]
  readonly isPurged: () => boolean
}): DoorStorage {
  const creating = createHold()
  const hasStorage = (): boolean => !options.isPurged() && options.init.isInitialized()
  return {
    init: options.creation === "creating-doors" ? guardInitToCreatingDoors(options.init, creating.held) : options.init,
    body: (storage, body) => {
      if (storage === undefined) return body
      if (storage.creates === true) return (within) => creating.during(() => body(within))
      return async (within) => (hasStorage() ? body(within) : storage.uninitialized())
    },
    bodySync: (storage, body) => {
      if (storage === undefined) return body
      if (storage.creates === true) return (within) => creating.duringSync(() => body(within))
      return (within) => (hasStorage() ? body(within) : storage.uninitialized())
    },
  }
}
