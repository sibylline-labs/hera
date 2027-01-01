/** Keys and JWTs as an app or an identity provider would make them, with WebCrypto alone. */
const encode = (value: string | Uint8Array): string => Buffer.from(value).toString("base64url")

const CURVE = { name: "ECDSA", namedCurve: "P-256" }
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }

export interface TestSigningKey {
  readonly jwk: Readonly<Record<string, string>>
  /** Signs `claims` as they are given. `header` may say something else than the truth. */
  readonly sign: (claims: object, header?: object) => Promise<string>
}

export async function makeSigningKey(kid: string, alg: "ES256" | "RS256" = "ES256"): Promise<TestSigningKey> {
  const pair = (await crypto.subtle.generateKey(alg === "ES256" ? CURVE : RSA, true, ["sign", "verify"])) as CryptoKeyPair
  const { kty, crv, x, y, n, e } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as unknown as Record<string, string>
  return {
    jwk: (alg === "ES256" ? { kty, crv, x, y, kid } : { kty, n, e, kid, alg, use: "sig" }) as Record<string, string>,
    sign: async (claims, header = {}) => {
      const signed = `${encode(JSON.stringify({ alg, kid, ...header }))}.${encode(JSON.stringify(claims))}`
      const how = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : RSA
      return `${signed}.${encode(new Uint8Array(await crypto.subtle.sign(how, pair.privateKey, Buffer.from(signed))))}`
    },
  }
}
