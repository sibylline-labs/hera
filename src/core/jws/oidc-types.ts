import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"

/** The algorithms a caller may accept. `none` and the HMAC family are not among them. */
export type HeraOidcAlgorithm = "ES256" | "RS256"

/** A set of public keys, as an issuer's `jwks_uri` answers it. */
export interface HeraOidcKeySet {
  readonly keys: ReadonlyArray<Readonly<Record<string, unknown>>>
}

/** What a token must say. No rule has a default, so a caller cannot forget one. */
export interface HeraOidcRules<S extends Schema.ConstraintDecoder<unknown>> {
  /** The application claims, decoded once the token is verified. */
  readonly claims: S
  readonly algorithms: ReadonlyArray<HeraOidcAlgorithm>
  readonly issuer: string
  /** One of the token's audiences. Read `registered.aud` when the token must name no other. */
  readonly audience: string
  /** The registered claims it must carry. `exp` is required whether or not it is named. */
  readonly required: ReadonlyArray<"exp" | "iat" | "jti" | "sub">
  readonly subject?: string | undefined
  /** The `typ` header, such as `at+jwt`, when tokens of several kinds share a key. */
  readonly typ?: string | undefined
  /** How far the signer's clock may be from this one: five minutes at most. */
  readonly toleranceMs: number
}

/** The registered claims of a verified token. `exp`, `nbf` and `iat` are seconds. */
export interface HeraOidcRegisteredClaims {
  readonly iss?: string
  readonly sub?: string
  readonly aud?: string | ReadonlyArray<string>
  readonly exp?: number
  readonly nbf?: number
  readonly iat?: number
  readonly jti?: string
}

export interface HeraOidcVerified<Claims> {
  readonly claims: Claims
  readonly registered: HeraOidcRegisteredClaims
}

/** Why a token was refused, and no more: the token's own words go nowhere. */
export type HeraOidcRefusal = "unknown_key" | "refused"

export interface HeraOidcKeySetsOptions<E> {
  /** Reads the key set of `name`, often its `jwks_uri`. Take the name from configuration, never from a token. */
  readonly lookup: (name: string) => Effect.Effect<HeraOidcKeySet, E>
  /** How long a key set is held. */
  readonly ttlMs: number
  /** The least time between two lookups made because a token named a key the held set lacks. */
  readonly againAfterMs: number
  /** The most key sets held at once. */
  readonly maxEntries: number
}

export interface HeraOidcKeySets<E> {
  readonly check: <S extends Schema.ConstraintDecoder<unknown>>(
    name: string,
    token: string,
    rules: HeraOidcRules<S>
  ) => Effect.Effect<HeraOidcVerified<S["Type"]>, HeraOidcRefusal | E>
}
