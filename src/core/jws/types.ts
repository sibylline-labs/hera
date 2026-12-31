import type * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import type { HeraConfigError } from "../config/index.js"

/** One public P-256 key of the set, ready for a relying party. Never holds a private member. */
export interface HeraJwsPublicJwk {
  readonly kty: "EC"
  readonly crv: "P-256"
  readonly x: string
  readonly y: string
  /** The keyring version (`"v2"`), as in the `kid` header of a token that key signed. */
  readonly kid: string
  readonly alg: "ES256"
  readonly use: "sig"
}

/** The JWK Set a relying party verifies against: one key per keyring version, in keyring order. */
export interface HeraJwks {
  readonly keys: ReadonlyArray<HeraJwsPublicJwk>
}

export interface HeraJwsSignInput {
  /** Signed as its UTF-8 bytes, unchanged: serialize it the way your verifiers expect. */
  readonly payload: string
  /** The `typ` header, e.g. `"JWT"`. */
  readonly typ: string
}

/** Signs under the keyring's current version. Exposes no private key. */
export interface HeraJwsSigner {
  /** The version that signs: the highest in the keyring. */
  readonly kid: string
  readonly jwks: HeraJwks
  /** A compact JWS whose protected header is `{ alg: "ES256", kid, typ }`. */
  readonly sign: (input: HeraJwsSignInput) => Effect.Effect<string, HeraConfigError>
}

export interface HeraJwtSignerOptions {
  /** `exp - iat`, in whole seconds: the longest life the issuer accepts (GitHub Apps: 600). */
  readonly lifetimeSeconds: number
  /** How far before now `iat` is set, so a verifier whose clock is behind accepts it. Default 60. */
  readonly clockSkewSeconds?: number | undefined
}

/** The claims a caller sets. `iat` and `exp` are the signer's own. */
export interface HeraJwtClaims {
  /** Who signs: a GitHub App's client id or app id. */
  readonly iss: string
}

/** Signs RS256 JWTs with one RSA key. Exposes no private key. */
export interface HeraJwtSigner {
  /** A compact JWT whose header is `{ alg: "RS256", typ: "JWT" }`. */
  readonly sign: (claims: HeraJwtClaims) => Effect.Effect<Redacted.Redacted<string>, HeraConfigError>
}
