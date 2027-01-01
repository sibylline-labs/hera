import { rs256JwtSigner } from "./jwt-signer.js"
import { checkJwt, KeySet } from "./oidc.js"
import { makeKeySets } from "./oidc-key-sets.js"
import { signer } from "./signer.js"

export type * from "./oidc-types.js"
export type * from "./types.js"

/**
 * `signer`: compact ES256 JWS signed under the current version of a `HeraConfig.keyring`, with the
 * public key set that verifies it. `rs256JwtSigner`: short-lived RS256 JWTs from an RSA private key PEM.
 */
export const HeraJws = {
  signer,
  rs256JwtSigner,
} as const

/**
 * Checks JWTs other parties signed. `checkJwt`: against keys the caller holds. `makeKeySets`: against
 * key sets looked up by name, held, and looked up again for a key they lack. `KeySet` decodes one.
 */
export const HeraOidc = {
  checkJwt,
  makeKeySets,
  KeySet,
} as const
