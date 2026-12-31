import { rs256JwtSigner } from "./jwt-signer.js"
import { signer } from "./signer.js"

export type * from "./types.js"

/**
 * `signer`: compact ES256 JWS signed under the current version of a `HeraConfig.keyring`, with the
 * public key set that verifies it. `rs256JwtSigner`: short-lived RS256 JWTs from an RSA private key PEM.
 */
export const HeraJws = {
  signer,
  rs256JwtSigner,
} as const
