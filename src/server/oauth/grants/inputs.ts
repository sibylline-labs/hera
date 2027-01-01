import * as Schema from "effect/Schema"
import { HeraSchema } from "../../../core/schema/index.js"
import { ByClient, Hash, Id } from "../inputs.js"

const MAX_SCOPES = 64
const RedirectUri = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))
/** 32 bytes of base64url. A `plain` challenge of another length has no place here. */
const S256Challenge = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u))

/** What a person has just agreed to. `code` is the hash of the code their browser carries back. */
export interface HeraStoreCode<Scope extends string> {
  readonly code: string
  readonly clientId: string
  readonly redirectUri: string
  /** The `code_challenge` of the request, whose method was `S256`. */
  readonly challenge: string
  readonly scopes: ReadonlyArray<Scope>
}
export interface HeraRedeemCode {
  readonly code: string
  readonly clientId: string
  /** Null when the app did not repeat it: PKCE already ties the code to whoever asked for it. */
  readonly redirectUri: string | null
  /** The `code_verifier` as the app sent it. Its S256 is taken here. */
  readonly verifier: string
  /** The hash of the refresh token that comes of it. */
  readonly next: string
}
export interface HeraRotateRefresh {
  readonly presented: string
  readonly clientId: string
  readonly next: string
}
export interface HeraSpendAssertion {
  /** The hash of the assertion's `jti`. */
  readonly jti: string
  /** The last moment the verifier would take it, in ms: its `exp` and the tolerance. */
  readonly expiresAt: number
}

export const Redeem = HeraSchema.closedStruct({
  code: Hash,
  clientId: Id,
  redirectUri: Schema.NullOr(RedirectUri),
  verifier: Schema.String.check(Schema.isMaxLength(256)),
  next: Hash,
})
export const Rotate = HeraSchema.closedStruct({ presented: Hash, clientId: Id, next: Hash })
export const ByGrant = HeraSchema.closedStruct({ grantId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)) })
export const Assertion = HeraSchema.closedStruct({ jti: Hash, expiresAt: Schema.Int })
export { ByClient }

/** The parts that depend on the consumer's scopes. */
export function scopeCodecs<Scope extends string>(scope: Schema.Codec<Scope, Scope>) {
  const Scopes = Schema.Array(scope).check(Schema.isMaxLength(MAX_SCOPES), Schema.isUnique())
  const Stored = Schema.fromJsonString(Scopes)
  const NewCode = HeraSchema.closedStruct({
    code: Hash,
    clientId: Id,
    redirectUri: RedirectUri,
    challenge: S256Challenge,
    scopes: Scopes,
  })
  return {
    NewCode: NewCode as unknown as Schema.Codec<HeraStoreCode<Scope>>,
    read: HeraSchema.decodeSync(Stored) as (stored: string) => ReadonlyArray<Scope>,
    write: HeraSchema.encodeSync(Stored) as (scopes: ReadonlyArray<Scope>) => string,
  }
}
