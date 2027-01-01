import type { HeraRpcClient } from "../../rpc/types.js"
import { type HeraPinnedNamespace, pinnedClient } from "../stubs.js"
import { OAuthGrantsObject } from "./object.js"
import type { HeraOAuthGrantsOptions } from "./options.js"
import { OAUTH_GRANTS_MIGRATIONS } from "./schema.js"

export type { HeraRedeemCode, HeraRotateRefresh, HeraSpendAssertion, HeraStoreCode } from "./inputs.js"
export type { HeraGrantOutcome, HeraListedGrant } from "./object.js"
export type { HeraOAuthGrantsOptions } from "./options.js"
export type { OAuthGrantsObject }

/** What a `user:` object answers. */
export type HeraUserGrantMethods<Scope extends string> = Pick<
  OAuthGrantsObject<unknown, Scope>,
  "storeCode" | "redeem" | "rotate" | "listGrants" | "revokeGrant" | "revokeClient" | "retireClient" | "close"
>
/** What a `client:` object answers. */
export type HeraAssertionMethods = Pick<OAuthGrantsObject<unknown, string>, "spendAssertion">

/** The configured base class, open to `extends`. */
export type HeraConfiguredOAuthGrants<Env, Scope extends string> = (abstract new (
  ctx: DurableObjectState,
  env: Env,
  overrides?: Partial<HeraOAuthGrantsOptions<Scope>>
) => OAuthGrantsObject<Env, Scope>) &
  Omit<typeof OAuthGrantsObject, "prototype">

function configure<Env, Scope extends string>(options: HeraOAuthGrantsOptions<Scope>): HeraConfiguredOAuthGrants<Env, Scope> {
  abstract class ConfiguredOAuthGrants extends OAuthGrantsObject<Env, Scope> {
    constructor(ctx: DurableObjectState, env: Env, overrides?: Partial<HeraOAuthGrantsOptions<Scope>>) {
      super(ctx, env, { ...options, ...overrides })
    }
  }
  return ConfiguredOAuthGrants
}

/**
 * The Durable Object behind an OAuth 2.1 authorization server: single-use PKCE codes, grants a person can
 * list and revoke, rotating refresh tokens, and the replay window of `private_key_jwt`.
 *
 * - `configure(options)`: the class to export, `class Grants extends OAuthGrants.configure<Env, Scope>({...}) {}`.
 * - `user(objects, userId)`, `client(objects, clientId)`: a typed client of one object.
 */
export const OAuthGrants = {
  configure,
  migrations: OAUTH_GRANTS_MIGRATIONS,
  user: <Scope extends string = string>(objects: HeraPinnedNamespace, userId: string): HeraRpcClient<HeraUserGrantMethods<Scope>> =>
    pinnedClient(objects, `user:${userId}`),
  client: (objects: HeraPinnedNamespace, clientId: string): HeraRpcClient<HeraAssertionMethods> =>
    pinnedClient(objects, `client:${clientId}`),
} as const
