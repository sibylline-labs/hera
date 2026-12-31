import type { HeraClientKey, HeraServiceSpec } from "./types.js"

type OwnedBinding<S extends HeraServiceSpec> = NonNullable<NonNullable<S["owns"]>["durableObjects"]>[number]["binding"]

/** The literal bindings of a spec's owned Durable Objects. A spec whose type names none has none. */
type OwnedBindingKey<S extends HeraServiceSpec> = string extends OwnedBinding<S> ? never : OwnedBinding<S>

/**
 * The declared clients that only an owned Durable Object calls, listed under that object's binding.
 * The Worker supplies no factory for them, and no door handler can read them.
 */
export type HeraDurableObjectClients<S extends HeraServiceSpec> = {
  readonly [Binding in OwnedBindingKey<S>]?: ReadonlyArray<HeraClientKey<S>>
}

/** The members of a tuple. An array of unknown length may hold none, so it names none. */
type Listed<List> = List extends ReadonlyArray<infer Key> ? (number extends List["length"] ? never : Key) : never

/** The client keys `Held` certainly lists. A list that may be absent names none. */
export type HeldClientKey<Held> = {
  [Binding in keyof Held]-?: undefined extends Held[Binding] ? never : Listed<Held[Binding]>
}[keyof Held]

/**
 * The client keys an owned Durable Object keeps from the Worker. Refuses a binding the service does
 * not own, a key it does not declare, and a key that has a factory too, for a caller the types did
 * not check.
 */
export function heldClients(service: HeraServiceSpec, held: unknown, factories: object): ReadonlySet<string> {
  if (held === undefined) return new Set()
  const refuse = (why: string) => new TypeError(`createWorker("${service.name}"): \`durableObjectClients\` ${why}`)
  if (typeof held !== "object" || held === null || Array.isArray(held)) {
    throw refuse("must map an owned Durable Object's binding to the clients it calls")
  }
  const owned = new Set(service.owns?.durableObjects?.map(({ binding }) => binding))
  const declared = service.clients ?? {}
  const keys = new Set<string>()
  for (const [binding, list] of Object.entries(held) as ReadonlyArray<[string, unknown]>) {
    if (!owned.has(binding)) throw refuse(`names a Durable Object the service does not own (${binding})`)
    if (!Array.isArray(list)) throw refuse(`must list the clients that ${binding} calls`)
    for (const key of list as ReadonlyArray<unknown>) {
      if (typeof key !== "string" || !Object.hasOwn(declared, key)) throw refuse(`lists a client the service does not declare (${String(key)})`)
      if (Object.hasOwn(factories, key)) throw refuse(`lists a client that \`clients\` builds for the Worker (${key})`)
      keys.add(key)
    }
  }
  return keys
}
