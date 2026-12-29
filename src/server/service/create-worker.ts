import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { HeraError } from "../../core/errors/index.js"
import { fn } from "../../core/fn/index.js"
import { OrgId } from "../../core/schema/index.js"
import { TenantIdentityError } from "../durable-object/types.js"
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
 * Only a door that states a platform exposure may run without an org. An unstated exposure is
 * read as a service binding, whose caller always holds one.
 */
function runsWithoutOrg(door: HeraServiceDoor): boolean {
  return door.exposure !== undefined && door.exposure !== "binding"
}

function verifiedOrg(door: HeraServiceDoor, org: unknown): Effect.Effect<OrgId | null, TenantIdentityError> {
  if (org === null && runsWithoutOrg(door)) return Effect.succeed(null)
  const decoded = Schema.decodeUnknownOption(OrgId)(org)
  return Option.isSome(decoded)
    ? Effect.succeed(decoded.value)
    : Effect.fail(new TenantIdentityError({ reason: "createWorker dispatch needs a verified OrgId" }))
}

type CreateWorker<Env extends object> = <
  const S extends HeraServiceSpec,
  Factories extends HeraClientFactories<S, Env>,
  Handlers extends Readonly<Record<HeraDoorKey<S>, unknown>>,
>(
  service: S,
  handlers: Handlers & HeraDoorHandlers<S, Env, HeraClientBag<S, Factories>, Handlers>,
  ...options: HeraCreateWorkerOptions<S, Factories>
) => HeraServiceWorker<S, Env, Handlers>

function build(
  service: HeraServiceSpec,
  handlers: Readonly<Record<string, AnyHandler>>,
  options?: { readonly clients?: Readonly<Record<string, HeraClientFactory<object>>> }
) {
  const doors = service.doors ?? {}
  const factories = options?.clients ?? {}
  requireSameKeys(service.name, "handlers", doors, handlers)
  requireSameKeys(service.name, "clients", service.clients ?? {}, factories)

  const dispatch = (key: string, invocation: HeraDoorInvocation<object>, input?: unknown) =>
    fn(`${service.name}.${key}`)(function* () {
      const door = Object.hasOwn(doors, key) ? doors[key] : undefined
      const handler = Object.hasOwn(handlers, key) ? handlers[key] : undefined
      if (door === undefined || handler === undefined) {
        return yield* Effect.fail(HeraError.notFound("No such door"))
      }
      const org = yield* verifiedOrg(door, invocation.org)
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
 * - `handlers` has one entry per declared door, and no other.
 * - `ctx.clients` has one entry per declared client. `options.clients` builds each from `env`;
 *   annotate that parameter, or TypeScript types the bag before it has read the factories.
 * - `ctx.tenantDo(binding)` answers the verified org's instance of a Durable Object the service owns.
 *
 * `env` is `Cloudflare.Env`; for another type call `createWorker<Env>()(service, handlers, options)`.
 *
 * Handlers and `dispatch` are Effects: run `dispatch` inside `Hera.rpcMethod` or a Hera route,
 * which own the promise boundary. Construction does no I/O and throws `TypeError` when the
 * handlers or clients do not match the spec.
 */
export function createWorker<Env extends object>(): CreateWorker<Env>
export function createWorker<
  const S extends HeraServiceSpec,
  Factories extends HeraClientFactories<S, Cloudflare.Env>,
  Handlers extends Readonly<Record<HeraDoorKey<S>, unknown>>,
>(
  service: S,
  handlers: Handlers & HeraDoorHandlers<S, Cloudflare.Env, HeraClientBag<S, Factories>, Handlers>,
  ...options: HeraCreateWorkerOptions<S, Factories>
): HeraServiceWorker<S, Cloudflare.Env, Handlers>
export function createWorker(...args: ReadonlyArray<unknown>): unknown {
  return args.length === 0 ? build : build(...(args as unknown as Parameters<typeof build>))
}
