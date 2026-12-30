import { createPublicKey, generateKeyPairSync, type KeyObject, verify } from "node:crypto"

/** A fresh private key as PKCS#8 DER hex, with its public half held apart from the code under test. */
export function freshKey(namedCurve = "P-256"): { readonly hex: string; readonly publicKey: KeyObject } {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve })
  return {
    hex: privateKey.export({ type: "pkcs8", format: "der" }).toString("hex"),
    publicKey: createPublicKey(privateKey),
  }
}

/** A fresh P-256 key whose PKCS#8 omits the optional public point (RFC 5915), as some key tools write it. */
export function freshKeyWithoutPoint(): { readonly hex: string; readonly publicKey: KeyObject } {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const scalar = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url").toString("hex")
  const p256 = "301306072a8648ce3d020106082a8648ce3d030107"
  return { hex: `3041020100${p256}042730250201010420${scalar}`, publicKey: createPublicKey(privateKey) }
}

/** Checks a compact ES256 JWS with `node:crypto`; answers the decoded header and payload text, or `undefined`. */
export function verifyWithNode(jws: string, key: KeyObject | object): { readonly header: unknown; readonly payload: string } | undefined {
  const [header, payload, signature, ...rest] = jws.split(".")
  if (header === undefined || payload === undefined || signature === undefined || rest.length > 0) return undefined
  const publicKey = "export" in key ? (key as KeyObject) : createPublicKey({ key: key as never, format: "jwk" })
  const ok = verify(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url")
  )
  if (!ok) return undefined
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString("utf8")),
    payload: Buffer.from(payload, "base64url").toString("utf8"),
  }
}
