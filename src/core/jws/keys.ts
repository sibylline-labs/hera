import type { HeraJwsPublicJwk } from "./types.js"

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const

/**
 * The public half of a P-256 PKCS#8 key, or `undefined` when the runtime exports no point. The
 * exported JWK also holds the private `d`, so only `x` and `y` are read from it.
 */
export async function publicJwk(kid: string, pkcs8: Uint8Array): Promise<HeraJwsPublicJwk | undefined> {
  const key = await crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8), P256, true, ["sign"])
  const { x, y } = (await crypto.subtle.exportKey("jwk", key)) as { readonly x?: unknown; readonly y?: unknown }
  if (typeof x !== "string" || typeof y !== "string") return undefined
  return { kty: "EC", crv: "P-256", x, y, kid, alg: "ES256", use: "sig" }
}

/** The key that signs, imported so that it can never be exported again. */
export function signingKey(pkcs8: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8), P256, false, ["sign"])
}
