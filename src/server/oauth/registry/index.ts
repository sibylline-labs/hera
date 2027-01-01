import type * as Schema from "effect/Schema"
import type { HeraRpcClient } from "../../rpc/types.js"
import { pinnedClient } from "../stubs.js"
import { ClientRegistryObject } from "./object.js"
import type { HeraClientObjects, HeraClientRegistryOptions } from "./options.js"
import { CLIENT_REGISTRY_MIGRATIONS } from "./schema.js"
import { originStanding } from "./standing.js"

export type { HeraOwnedClient } from "./app.js"
export type { HeraClientStatus, HeraLiveClientStatus } from "./lifecycle.js"
export type { HeraClientNotice, HeraClientNoticeKind, HeraClientObjects, HeraClientRegistryOptions } from "./options.js"
export type { HeraQuotaBucket } from "./quota.js"
export type { HeraClientStanding } from "./standing.js"
export type { ClientRegistryObject }

/** What a `client:` object answers. */
export type HeraClientMethods<Details, Quota extends string, Encoded> = Pick<
  ClientRegistryObject<unknown, Details, Quota, Encoded>,
  | "register"
  | "read"
  | "update"
  | "issueCode"
  | "withdrawCode"
  | "redeemCode"
  | "retire"
  | "standing"
  | "credentials"
  | "addHolder"
  | "spend"
  | "suspend"
  | "reinstate"
  | "purge"
>
/** What an `origin:` object answers. */
export type HeraOriginMethods = Pick<ClientRegistryObject<unknown, unknown, string, unknown>, "listed" | "list" | "unlist">

/** The configured base class, open to `extends`. */
export type HeraConfiguredClientRegistry<Env, Details, Quota extends string, Encoded> = (abstract new (
  ctx: DurableObjectState,
  env: Env,
  overrides?: Partial<HeraClientRegistryOptions<Env, Details, Quota, Encoded>>
) => ClientRegistryObject<Env, Details, Quota, Encoded>) &
  Omit<typeof ClientRegistryObject, "prototype">

/** The schema of an app's details, which says both how they are sent and how they are answered. */
type DetailsSchema = Schema.Codec<any, any>

function configure<Env, Details extends DetailsSchema, Quota extends string>(
  options: HeraClientRegistryOptions<Env, Details["Type"], Quota, Details["Encoded"]>
): HeraConfiguredClientRegistry<Env, Details["Type"], Quota, Details["Encoded"]> {
  abstract class ConfiguredClientRegistry extends ClientRegistryObject<Env, Details["Type"], Quota, Details["Encoded"]> {
    constructor(ctx: DurableObjectState, env: Env, overrides?: Partial<typeof options>) {
      super(ctx, env, { ...options, ...overrides })
    }
  }
  return ConfiguredClientRegistry
}

/**
 * The Durable Object behind a registry of other people's apps: their lifecycle, the proof of their contact
 * address, their daily quota, and which origins may read a gateway's replies.
 *
 * - `configure(options)`: the class to export, `class Registry extends ClientRegistry.configure<Env, typeof Details, Quota>({...}) {}`.
 * - `client<typeof Details, Quota>(objects, env, clientId)`: a typed client of one app's object.
 * - `originStanding(objects, env, origin)`: whether an active app registered an origin.
 */
export const ClientRegistry = {
  configure,
  migrations: CLIENT_REGISTRY_MIGRATIONS,
  client: <Details extends DetailsSchema = Schema.Codec<unknown>, Quota extends string = string>(
    objects: HeraClientObjects,
    env: object,
    clientId: string
  ): HeraRpcClient<HeraClientMethods<Details["Type"], Quota, Details["Encoded"]>> =>
    pinnedClient({ namespace: objects.registry, jurisdiction: objects.jurisdiction, env }, `client:${clientId}`),
  originStanding,
} as const
