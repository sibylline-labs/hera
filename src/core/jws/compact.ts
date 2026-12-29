import type { HeraJwsSignInput } from "./types.js"

const encoder = new TextEncoder()

function base64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** A compact ES256 JWS (RFC 7515). WebCrypto's ECDSA signature is already the raw `r || s` it carries. */
export async function signCompact(key: CryptoKey, kid: string, input: HeraJwsSignInput): Promise<string> {
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "ES256", kid, typ: input.typ })))
  const signingInput = `${header}.${base64Url(encoder.encode(input.payload))}`
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(signingInput)
  )
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`
}
