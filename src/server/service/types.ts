import type * as Effect from "effect/Effect"
import type { HeraVerifiedOrg } from "../../core/authority/verified-org.js"
import type { HeraError } from "../../core/errors/index.js"
import type { OrgId } from "../../core/schema/index.js"
import type { TenantIdentityError } from "../durable-object/types.js"
import type { HeraDoorMethodChoice, HeraDoorMethodName, HeraDoorMethods, HeraDoorTarget } from "./door-methods.js"
import type { HeldClientKey, HeraDurableObjectClients } from "./durable-object-clients.js"
import type { DurableObjectNotOwnedError, DurableObjectUnavailableError } from "./errors.js"

/**
 * The part of a `@sibylline-labs/pragma` `defineService(...)` value that `createWorker` reads.
 * Pragma owns the shape; this is a structural mirror, so Hera takes no dependency on it.
 */
export interface HeraServiceSpec {
  readonly name: string
  readonly tenant?: { readonly keyPattern: string } | undefined
  readonly owns?:
    | {
        /** Not read. Stated so that a service owning objects and no Durable Object matches. */
        readonly objects?: ReadonlyArray<unknown> | undefined
        readonly durableObjects?: ReadonlyArray<HeraServiceDurableObject> | undefined
      }
    | undefined
  readonly doors?: Readonly<Record<string, HeraServiceDoor>> | undefined
  readonly clients?: Readonly<Record<string, HeraServiceClient>> | undefined
}

/** An exposure whose caller is not another service, so an invocation may have no org. */
export type HeraPlatformExposure = "public" | "webhook" | "queue" | "cron"

export interface HeraServiceDoor {
  readonly door: string
  /** Left out, the door is a service binding. A door that declares `open` must state it. */
  readonly exposure?: HeraPlatformExposure | "binding" | undefined
  /** Why callers reach the door without a minted state. It never decides whether an org is needed. */
  readonly open?: { readonly because: string } | undefined
}

export interface HeraServiceClient {
  readonly to: string
}

export interface HeraServiceDurableObject {
  readonly binding: string
  readonly className: string
  readonly jurisdiction: "us" | "eu" | "global"
}

/**
 * The literal keys of a spec's `doors` or `clients`. A spec that omits the member has type
 * `Record<string, ...>`, whose key set is `string`: that is no declared key, not every key.
 */
type DeclaredKey<T> = string extends keyof T ? never : keyof T & string

export type HeraDoorKey<S extends HeraServiceSpec> = DeclaredKey<NonNullable<S["doors"]>>
export type HeraClientKey<S extends HeraServiceSpec> = DeclaredKey<NonNullable<S["clients"]>>

/** Builds one declared client from the invocation's `env`. */
export type HeraClientFactory<Env> = (env: Env) => unknown

/** The declared clients the Worker itself calls: all but those `Held` leaves to a Durable Object. */
type WorkerClientKey<S extends HeraServiceSpec, Held> = Exclude<HeraClientKey<S>, HeldClientKey<Held>>

/** One factory per declared client that the Worker calls, and no other. */
export type HeraClientFactories<S extends HeraServiceSpec, Env, Held = undefined> = {
  readonly [K in WorkerClientKey<S, Held>]: HeraClientFactory<Env>
}

/** `ctx.clients`: what each factory answered. A client left to a Durable Object is not in it. */
export type HeraClientBag<S extends HeraServiceSpec, Factories, Held = undefined> = {
  readonly [K in WorkerClientKey<S, Held>]: K extends keyof Factories
    ? Factories[K] extends (...args: ReadonlyArray<never>) => infer C
      ? C
      : never
    : never
}

type NamespaceKey<Env> = {
  [K in keyof Env & string]: Env[K] extends DurableObjectNamespace<infer _> ? K : never
}[keyof Env & string]

type StubOf<Namespace> = Namespace extends DurableObjectNamespace<infer T> ? DurableObjectStub<T> : never

export type HeraTenantDoError =
  | DurableObjectNotOwnedError
  | DurableObjectUnavailableError
  | TenantIdentityError

/**
 * The org's instance of an owned Durable Object: `org:<OrgId>` in the jurisdiction the spec
 * declares. `binding` is a namespace of `Env`; whether the service owns it is refused at run time.
 */
export type HeraTenantDo<Env> = <K extends NamespaceKey<Env>>(
  binding: K
) => Effect.Effect<StubOf<Env[K]>, HeraTenantDoError>

/** What a door handler receives beside its input. */
export interface HeraDoorContext<Env, Clients> {
  readonly service: string
  /** The door's SRN, as the spec declares it. */
  readonly door: string
  readonly env: Env
  /** The verified org, or `null` where the invocation had none (`HeraDoorOrg` says which may). */
  readonly org: OrgId | null
  readonly clients: Clients
  readonly tenantDo: HeraTenantDo<Env>
}

/** A handler for one door. Annotate `input` with the type the door takes, or leave it out. */
export type HeraDoorHandler<Env, Clients> = (
  ctx: HeraDoorContext<Env, Clients>,
  input: never
) => Effect.Effect<unknown, unknown, unknown>

/** Types each key of `Handlers` as its door's handler or methods, and a key that names no door as `never`. */
export type HeraDoorHandlers<S extends HeraServiceSpec, Env, Clients, Handlers> = {
  readonly [K in keyof Handlers]: K extends HeraDoorKey<S>
    ? HeraDoorHandler<Env, Clients> | HeraDoorMethods<Env, Clients>
    : never
}

/** Turns every key of `T` outside `Allowed` into a compile error at that key. */
export type NoOtherKeys<T, Allowed extends string> = {
  readonly [K in Exclude<keyof T, Allowed>]: never
}

/**
 * States that a Worker serves one tenant and has no org at all, whatever `tenant` its spec declares.
 * Every door then takes `org: null` and refuses an org, so a Worker that has orgs cannot use it to
 * let one door off.
 */
export interface HeraSingleTenant {
  /** Why there is no org to verify. Shown to a reviewer; a blank one throws at construction. */
  readonly because: string
}

/** The options any Worker may state, whether or not it builds a client. */
interface HeraWorkerStatements<S extends HeraServiceSpec, Single, Held> {
  readonly singleTenant?: Single
  /** The declared clients that only an owned Durable Object calls, by that object's binding. */
  readonly durableObjectClients?: Held & NoOtherKeys<Held, keyof HeraDurableObjectClients<S> & string>
}

/** The trailing arguments of `createWorker`: `clients` is required exactly when the Worker calls a declared one. */
export type HeraCreateWorkerOptions<S extends HeraServiceSpec, Factories, Single = undefined, Held = undefined> = [
  WorkerClientKey<S, Held>,
] extends [never]
  ? [options?: HeraWorkerStatements<S, Single, Held> & { readonly clients?: never }]
  : [
      options: HeraWorkerStatements<S, Single, Held> & {
        readonly clients: Factories & NoOtherKeys<Factories, WorkerClientKey<S, Held>>
      },
    ]

/** `true` for each member of `S` whose type has a `tenant`, optional or not. */
type MayDeclareTenant<S> = S extends unknown ? ("tenant" extends keyof S ? true : never) : never

/**
 * The org an invocation of `Door` takes. `null` is allowed when the door's type states a platform
 * exposure, or the spec's type has no `tenant` at all; a type that leaves `tenant` optional may
 * hide one, so it needs an org. With `singleTenant`, `null` is the only org. The tuples keep a
 * union from passing when only some of its members do.
 */
export type HeraDoorOrg<Door, S = HeraServiceSpec, Single = undefined> = [Single] extends [HeraSingleTenant]
  ? null
  : [Door] extends [{ readonly exposure: HeraPlatformExposure }]
    ? HeraVerifiedOrg | null
    : [MayDeclareTenant<S>] extends [never]
      ? HeraVerifiedOrg | null
      : HeraVerifiedOrg

/** The verified facts of one invocation. */
export interface HeraDoorInvocation<Env, Door = { readonly exposure: HeraPlatformExposure }, S = HeraServiceSpec, Single = undefined> {
  readonly env: Env
  /**
   * The org the caller's own boundary verified: `Hera.verifiedOrg(verifier)` or an authed route's
   * `ctx.verifiedOrg`. An `OrgId` does not compile and is refused. `null` states that there
   * is none: on a platform door, in a service with no `tenant`, or in a `singleTenant` Worker. It
   * is refused on any other door.
   */
  readonly org: HeraDoorOrg<Door, S, Single>
}

type DoorOf<S extends HeraServiceSpec, K> = K extends keyof NonNullable<S["doors"]> ? NonNullable<S["doors"]>[K] : never

/**
 * Makes a door that declares `open` and leaves `exposure` out a compile error at that door. Its
 * exposure could come from the Worker's config, which `createWorker` cannot read.
 */
export type HeraStatedDoors<S extends HeraServiceSpec> = {
  readonly doors?: {
    readonly [K in HeraDoorKey<S>]: DoorOf<S, K> extends { readonly open: object }
      ? DoorOf<S, K> extends { readonly exposure: string }
        ? unknown
        : { readonly exposure: HeraPlatformExposure | "binding" }
      : unknown
  }
}

type InputOf<H> = H extends (ctx: never, ...rest: infer Rest) => unknown
  ? Rest extends readonly []
    ? readonly []
    : Rest
  : never

type ReplyOf<H> = H extends (...args: never) => Effect.Effect<infer A, infer E, infer R>
  ? Effect.Effect<A, E | HeraError | TenantIdentityError, R>
  : never

/** A Worker wired from its service spec. */
export interface HeraServiceWorker<S extends HeraServiceSpec, Env, Handlers, Single = undefined> {
  readonly service: S
  /**
   * Runs one door's handler with its scoped context. A door with several methods takes the one
   * `invocation.method` names. Refuses before the handler on a bad org.
   */
  readonly dispatch: <
    K extends HeraDoorKey<S> & keyof Handlers,
    M extends HeraDoorMethodName<Handlers[K]> = HeraDoorMethodName<Handlers[K]>,
  >(
    door: K,
    invocation: HeraDoorInvocation<Env, DoorOf<S, K>, S, Single> & HeraDoorMethodChoice<M>,
    ...input: InputOf<HeraDoorTarget<Handlers[K], M>>
  ) => ReplyOf<HeraDoorTarget<Handlers[K], M>>
  /** Answers 404: a Worker reached only through its bindings exports this as its default. */
  readonly fetch: () => Response
}
