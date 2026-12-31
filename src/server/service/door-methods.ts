import type * as Effect from "effect/Effect"
import type { HeraDoorHandler } from "./types.js"

/** The handlers of a door with several methods, by method name. Each has its own input and reply. */
export type HeraDoorMethods<Env, Clients> = Readonly<Record<string, HeraDoorHandler<Env, Clients>>>

type AnyFunction = (...args: never) => unknown

/**
 * The method names a dispatch to `Door` may give: `undefined` for a single handler, and `never`
 * for a union of the two forms, which no one name fits.
 */
export type HeraDoorMethodName<Door> = [Door] extends [AnyFunction]
  ? undefined
  : [Extract<Door, AnyFunction>] extends [never]
    ? keyof Door & string
    : never

/** The handler that `Method` names, or the door's single one. */
export type HeraDoorTarget<Door, Method> = [Method] extends [undefined] ? Door : Method extends keyof Door ? Door[Method] : never

/** The part of an invocation that names the method: required on a door that has methods, absent on any other. */
export type HeraDoorMethodChoice<Method> = [Method] extends [undefined] ? { readonly method?: never } : { readonly method: Method }

type Handler = (ctx: never, input: unknown) => Effect.Effect<unknown, unknown, unknown>

/** Refuses a door whose handler is neither a function nor a map of functions, for a caller the types did not check. */
export function requireHandlers(service: string, handlers: object): void {
  for (const [door, entry] of Object.entries(handlers) as ReadonlyArray<[string, unknown]>) {
    if (typeof entry === "function") continue
    const methods = typeof entry === "object" && entry !== null ? Object.values(entry) : []
    if (methods.length > 0 && methods.every((method) => typeof method === "function")) continue
    throw new TypeError(`createWorker("${service}"): the \`${door}\` door needs a handler, or a map of named handlers`)
  }
}

/**
 * The handler an invocation reaches: the door's single one when it names no method, or its own
 * method of that name. Any other pairing reaches none.
 */
export function resolveHandler<H extends Handler>(door: H | Readonly<Record<string, H>> | undefined, method: unknown): H | undefined {
  if (typeof door === "function") return method === undefined ? door : undefined
  return door !== undefined && typeof method === "string" && Object.hasOwn(door, method) ? door[method] : undefined
}
