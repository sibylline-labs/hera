import { generateKeyPairSync, type KeyObject, verify } from "node:crypto"

export interface RsaFixture {
  readonly pkcs1: string
  readonly pkcs8: string
  readonly encrypted: string
  readonly publicKey: KeyObject
}

/** A fresh RSA key in the PEM forms key tools write. Slow to make at 2048 bits: make one per file. */
export function freshRsa(modulusLength = 2048): RsaFixture {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength })
  return {
    pkcs1: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    pkcs8: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    encrypted: privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "fixture" }).toString(),
    publicKey,
  }
}

/** A fresh P-256 key as PKCS#8 PEM: the right envelope around the wrong algorithm. */
export const freshEcPem = (): string =>
  generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()

/** Checks a compact RS256 JWS with `node:crypto`; answers its decoded header and claims, or `undefined`. */
export function verifyRs256(jwt: string, publicKey: KeyObject): { readonly header: unknown; readonly claims: unknown } | undefined {
  const [header, claims, signature, ...rest] = jwt.split(".")
  if (header === undefined || claims === undefined || signature === undefined || rest.length > 0) return undefined
  if (!verify("sha256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"))) return undefined
  const read = (part: string): unknown => JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
  return { header: read(header), claims: read(claims) }
}
