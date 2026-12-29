import { signer } from "./signer.js"

export type * from "./types.js"

/**
 * Compact ES256 JWS signed under the current version of a `HeraConfig.keyring`, with the public key
 * set that verifies it.
 */
export const HeraJws = {
  signer,
} as const
