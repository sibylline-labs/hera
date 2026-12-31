import * as Effect from "effect/Effect"
import { verifiedOrgId } from "../../core/authority/verified-org.js"
import { HeraError } from "../../core/errors/index.js"
import { fn } from "../../core/fn/index.js"
import type { OrgId } from "../../core/schema/index.js"
import { TenantIdentityError } from "../durable-object/types.js"
import { requireHandlers, resolveHandler } from "./door-methods.js"
import { heldClients, type HeraDurableObjectClients } from "./durable-object-clients.js"
import { tenantDoAccessor } from "./tenant-do.js"
import type {
  HeraClientBag,
  HeraClientFactories,
  HeraClientFactory,
  HeraCreateWorkerOptions,
  HeraDoorContext,
  HeraDoorHandlers,
  HeraDoorInvocation,
  HeraDoorKey,
  HeraServiceDoor,
  HeraServiceSpec,
  HeraServiceWorker,
  HeraSingleTenant,
  HeraStatedDoors,
  HeraTenantDo,
} from "./types.js"

type AnyHandler = (ctx: HeraDoorContext<object, object>, input: unknown) => Effect.Effect<unknown, unknown, unknown>

/** Refuses a map whose keys are not exactly the declared ones, for a caller the types did not check. */
function requireSameKeys(service: string, what: string, declared: object, given: object): void {
  const missing = Object.keys(declared).filter((key) => !Object.hasOwn(given, key))
  const extra = Object.keys(given).filter((key) => !Object.hasOwn(declared, key))
  if (missing.length === 0 && extra.length === 0) return
  throw new TypeError(
    `createWorker("${service}"): ${what} do not match the service spec (missing: ${missing.join(", ") || "none"}; undeclared: ${extra.join(", ") || "none"})`
  )
}

/** The declared clients, each built on first read and kept for the invocation. */
function clientBag(factories: Readonly<Record<string, HeraClientFactory<object>>>, env: object): object {
  const bag = Object.create(null) as Record<string, unknown>
  for (const [key, make] of Object.entries(factories)) {
    let built: { readonly client: unknown } | undefined
    Object.defineProperty(bag, key, {
      enumerable: true,
      get: () => (built ??= { client: make(env) }).client,
    })
  }
  return Object.freeze(bag)
}

/**
 * Refuses a door that declares `open` and no `exposure`: `pragma lint` may read its exposure from
 * the Worker's config, which is not in the spec, so dispatch would guess whether it needs an org.
 */
function requireStatedExposure(service: string, doors: Readonly<Record<string, HeraServiceDoor>>): void {
  const unstated = Object.keys(doors).filter((key) => doors[key]?.open !== undefined && doors[key]?.exposure === undefined)
  if (unstated.length === 0) return
  throw new TypeError(
    `createWorker("${service}"): a door that declares \`open\` must state its \`exposure\` (unstated: ${unstated.join(", ")})`
  )
}

/** Refuses a `singleTenant` that gives no reason, for a caller the types did not check. */
function requireReason(service: string, singleTenant: unknown): void {
  if (singleTenant === undefined) return
  const because = (singleTenant as Partial<HeraSingleTenant> | null)?.because
  if (typeof because === "string" && because.trim() !== "") return
  throw new TypeError(`createWorker("${service}"): \`singleTenant\` must say why the Worker has no org: { because: "..." }`)
}

/**
 * Which orgs a door takes; `HeraDoorOrg` is the same rule as a type. A `singleTenant` Worker takes
 * none. Otherwise a door runs without an org when it states a platform exposure or its service
 * declares no `tenant`. An unstated exposure is read as a service binding, whose caller holds one.
 */
function orgRule(service: HeraServiceSpec, singleTenant: boolean, door: HeraServiceDoor): "none" | "optional" | "required" {
  if (singleTenant) return "none"
  const platform = door.exposure !== undefined && door.exposure !== "binding"
  return platform || service.tenant === undefined ? "optional" : "required"
}

/** The org the invocation proves. A bare `OrgId` proves none: its format says nothing about who sent it. */
function provenOrg(rule: ReturnType<typeof orgRule>, org: unknown): Effect.Effect<OrgId | null, TenantIdentityError> {
  if (org === null && rule !== "required") return Effect.succeed(null)
  if (rule === "none") return Effect.fail(new TenantIdentityError({ reason: "a singleTenant Worker takes no org" }))
  const orgId = verifiedOrgId(org)
  return orgId !== undefined
    ? Effect.succeed(orgId)
    : Effect.fail(new TenantIdentityError({ reason: "createWorker dispatch needs a HeraVerifiedOrg" }))
}

type CreateWorker<Env extends object> = <
  const S extends HeraServiceSpec,
  Factories extends HeraClientFactories<S, Env, Held>,
  Handlers extends Readonly<Record<HeraDoorKey<S>, unknown>>,
  Single extends HeraSingleTenant | undefined = undefined,
  const Held extends HeraDurableObjectClients<S> | undefined = undefined,
>(
  service: S & HeraStatedDoors<S>,
  handlers: Handlers & HeraDoorHandlers<S, Env, HeraClientBag<S, Factories, Held>, Handlers>,
  ...options: HeraCreateWorkerOptions<S, Factories, Single, Held>
) => HeraServiceWorker<S, Env, Handlers, Single>

function build(
  service: HeraServiceSpec,
  handlers: Readonly<Record<string, AnyHandler | Readonly<Record<string, AnyHandler>>>>,
  options?: {
    readonly clients?: Readonly<Record<string, HeraClientFactory<object>>>
    readonly singleTenant?: HeraSingleTenant
    readonly durableObjectClients?: unknown
  }
) {
  const doors = service.doors ?? {}
  const factories = options?.clients ?? {}
  const singleTenant = options?.singleTenant
  requireStatedExposure(service.name, doors)
  requireReason(service.name, singleTenant)
  requireSameKeys(service.name, "handlers", doors, handlers)
  requireHandlers(service.name, handlers)
  const held = heldClients(service, options?.durableObjectClients, factories)
  const called = Object.fromEntries(Object.entries(service.clients ?? {}).filter(([key]) => !held.has(key)))
  requireSameKeys(service.name, "clients", called, factories)

  const dispatch = (key: string, invocation: HeraDoorInvocation<object> & { readonly method?: unknown }, input?: unknown) => {
    const door = Object.hasOwn(doors, key) ? doors[key] : undefined
    const method = invocation.method
    const handler = resolveHandler(Object.hasOwn(handlers, key) ? handlers[key] : undefined, method)
    // Only a method that exists reaches the span's name, so a caller's text cannot.
    const span = handler !== undefined && typeof method === "string" ? `${key}.${method}` : key
    return fn(`${service.name}.${span}`)(function* () {
      if (door === undefined) return yield* Effect.fail(HeraError.notFound("No such door"))
      if (handler === undefined) return yield* Effect.fail(HeraError.notFound("No such method on this door"))
      const org = yield* provenOrg(orgRule(service, singleTenant !== undefined, door), invocation.org)
      const ctx: HeraDoorContext<object, object> = {
        service: service.name,
        door: door.door,
        env: invocation.env,
        org,
        clients: clientBag(factories, invocation.env),
        tenantDo: tenantDoAccessor(service, invocation.env, org) as HeraTenantDo<object>,
      }
      return yield* handler(ctx, input)
    })()
  }

  return Object.freeze({
    service,
    dispatch,
    fetch: () => HeraError.toResponse(HeraError.notFound("No such endpoint")),
  })
}

/**
 * Wires a Worker from its `pragma.ts` `defineService(...)` value, so no second file restates its
 * boundaries.
 *
 * - `handlers` has one entry per declared door, and no other: a handler, or a map of named methods
 *   that `dispatch` picks from by `invocation.method`.
 * - `ctx.clients` has one entry per declared client. `options.clients` builds each from `env`;
 *   annotate that parameter, or TypeScript types the bag before it has read the factories.
 * - `options.durableObjectClients` lists the clients that only an owned Durable Object calls. They
 *   take no factory and are not in `ctx.clients`.
 * - `ctx.tenantDo(binding)` answers the verified org's instance of a Durable Object the service owns.
 *
 * `env` is `Cloudflare.Env`; for another type call `createWorker<Env>()(service, handlers, options)`.
 *
 * `dispatch` takes a proof of the org (`Hera.verifiedOrg(verifier)`, or an authed route's
 * `ctx.verifiedOrg`), never an `OrgId`. `null` is for a door that has no org (`HeraDoorOrg`);
 * `options.singleTenant` states that no door of this Worker has one.
 *
 * Handlers and `dispatch` are Effects: run `dispatch` inside `Hera.rpcMethod` or a Hera route,
 * which own the promise boundary. Construction does no I/O and throws `TypeError` when the
 * handlers, clients or `durableObjectClients` do not match the spec, an `open` door leaves out its
 * `exposure`, or `singleTenant` gives no reason.
 */
export function createWorker<Env extends object>(): CreateWorker<Env>
export function createWorker<
  const S extends HeraServiceSpec,
  Factories extends HeraClientFactories<S, Cloudflare.Env, Held>,
  Handlers extends Readonly<Record<HeraDoorKey<S>, unknown>>,
  Single extends HeraSingleTenant | undefined = undefined,
  const Held extends HeraDurableObjectClients<S> | undefined = undefined,
>(
  service: S & HeraStatedDoors<S>,
  handlers: Handlers & HeraDoorHandlers<S, Cloudflare.Env, HeraClientBag<S, Factories, Held>, Handlers>,
  ...options: HeraCreateWorkerOptions<S, Factories, Single, Held>
): HeraServiceWorker<S, Cloudflare.Env, Handlers, Single>
export function createWorker(...args: ReadonlyArray<unknown>): unknown {
  return args.length === 0 ? build : build(...(args as unknown as Parameters<typeof build>))
}
