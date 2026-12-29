import type * as Effect from "effect/Effect"
import type { HeraError } from "../../core/errors/index.js"
import type { OrgId } from "../../core/schema/index.js"
import type { TenantIdentityError } from "../durable-object/types.js"
import type { DurableObjectNotOwnedError, DurableObjectUnavailableError } from "./errors.js"

/**
 * The part of a `@sibylline-labs/pragma` `defineService(...)` value that `createWorker` reads.
 * Pragma owns the shape; this is a structural mirror, so Hera takes no dependency on it.
 */
export interface HeraServiceSpec {
  readonly name: string
  readonly tenant?: { readonly keyPattern: string } | undefined
  readonly owns?:
    | { readonly durableObjects?: ReadonlyArray<HeraServiceDurableObject> | undefined }
    | undefined
  readonly doors?: Readonly<Record<string, HeraServiceDoor>> | undefined
  readonly clients?: Readonly<Record<string, HeraServiceClient>> | undefined
}

export interface HeraServiceDoor {
  readonly door: string
  readonly exposure?: "public" | "webhook" | "binding" | "queue" | "cron" | undefined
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

/** One factory per declared client, and no other. */
export type HeraClientFactories<S extends HeraServiceSpec, Env> = {
  readonly [K in HeraClientKey<S>]: HeraClientFactory<Env>
}

/** `ctx.clients`: what each declared client's factory answered. */
export type HeraClientBag<S extends HeraServiceSpec, Factories> = {
  readonly [K in HeraClientKey<S>]: K extends keyof Factories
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
  /** The verified org, or `null` on a platform door (cron, queue, public, webhook) invoked without one. */
  readonly org: OrgId | null
  readonly clients: Clients
  readonly tenantDo: HeraTenantDo<Env>
}

/** A handler for one door. Annotate `input` with the type the door takes, or leave it out. */
export type HeraDoorHandler<Env, Clients> = (
  ctx: HeraDoorContext<Env, Clients>,
  input: never
) => Effect.Effect<unknown, unknown, unknown>

/** Types each key of `Handlers` as its door's handler, and a key that names no door as `never`. */
export type HeraDoorHandlers<S extends HeraServiceSpec, Env, Clients, Handlers> = {
  readonly [K in keyof Handlers]: K extends HeraDoorKey<S> ? HeraDoorHandler<Env, Clients> : never
}

/** Turns every key of `T` outside `Allowed` into a compile error at that key. */
export type NoOtherKeys<T, Allowed extends string> = {
  readonly [K in Exclude<keyof T, Allowed>]: never
}

/** The trailing arguments of `createWorker`: `clients` is required exactly when the spec declares one. */
export type HeraCreateWorkerOptions<S extends HeraServiceSpec, Factories> = [HeraClientKey<S>] extends [never]
  ? []
  : [options: { readonly clients: Factories & NoOtherKeys<Factories, HeraClientKey<S>> }]

/** The verified facts of one invocation. */
export interface HeraDoorInvocation<Env> {
  readonly env: Env
  /**
   * The org the caller's own boundary verified, never one read from the input. `null` states that
   * a platform door has none; a service-binding door refuses it.
   */
  readonly org: OrgId | null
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
export interface HeraServiceWorker<S extends HeraServiceSpec, Env, Handlers> {
  readonly service: S
  /** Runs one door's handler with its scoped context. Refuses before the handler on a bad org. */
  readonly dispatch: <K extends HeraDoorKey<S> & keyof Handlers>(
    door: K,
    invocation: HeraDoorInvocation<Env>,
    ...input: InputOf<Handlers[K]>
  ) => ReplyOf<Handlers[K]>
  /** Answers 404: a Worker reached only through its bindings exports this as its default. */
  readonly fetch: () => Response
}
