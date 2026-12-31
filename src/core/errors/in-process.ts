/**
 * Keeps values off an error's own properties. workerd copies every own property of an error that
 * leaves a Durable Object or entrypoint method to the caller, non-enumerable ones and `cause`
 * included; it copies neither a private field nor what a prototype getter answers.
 */

/** Removes `keys` from `self`'s own properties and answers the values they held. */
function takeOwn(self: object, keys: ReadonlyArray<string>): ReadonlyMap<string, unknown> {
  const taken = new Map<string, unknown>()
  for (const key of keys) {
    if (!Object.hasOwn(self, key)) continue
    taken.set(key, Reflect.get(self, key))
    Reflect.deleteProperty(self, key)
  }
  return taken
}

/**
 * Defines an accessor for each of `keys` on `prototype`, read through `read`. The setter writes an own
 * property, as assignment did without the accessor: the base constructor assigns the fields it is
 * given, and `takeOwn` then collects them.
 */
function defineInProcess(
  prototype: object,
  keys: ReadonlyArray<string>,
  read: (self: object, key: string) => unknown
): void {
  for (const key of keys) {
    Object.defineProperty(prototype, key, {
      configurable: true,
      get(this: object) {
        return read(this, key)
      },
      set(this: object, value: unknown) {
        Object.defineProperty(this, key, { value, configurable: true, enumerable: true, writable: true })
      },
    })
  }
}

/**
 * A class like `Base` whose instances hold `keys` in a private field behind getters: each still reads
 * on the instance, and none is an own property.
 */
export function keepInProcess<C extends new (...args: Array<any>) => object>(Base: C, keys: ReadonlyArray<string>): C {
  class InProcess extends Base {
    readonly #held: ReadonlyMap<string, unknown>

    constructor(...args: Array<any>) {
      super(...args)
      this.#held = takeOwn(this, keys)
    }

    static {
      defineInProcess(this.prototype, keys, (self, key) => (#held in self ? self.#held.get(key) : undefined))
    }
  }
  return InProcess
}
