/**
 * The RS256 door to `effect/jose`, beside `es256.ts`: an RSA private key PEM in, a compact JWT signer
 * out. `effect/jose` is unstable, so none of its types may appear in a signature here.
 *
 * Effect reads the PEM (PKCS#1 or PKCS#8) but keeps the private key as bytes. WebCrypto then imports
 * those bytes again as the key that signs, so that it can never be exported.
 */
import * as KeyFormat from "effect/crypto/KeyFormat"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Signature from "effect/crypto/Signature"
import * as Effect from "effect/Effect"
import type { PrivateKey } from "effect/jose/Jwk"
import * as Jws from "effect/jose/Jws"
import * as Layer from "effect/Layer"
import type * as Redacted from "effect/Redacted"
import { sealed } from "../crypto/hera-crypto.js"

/** RFC 7518 section 3.3. The runtimes sign with shorter keys, so the length is checked here. */
const MIN_MODULUS_BITS = 2048

const encoder = new TextEncoder()
const signatures = Layer.provide(Signature.layerWebCrypto, SecureRandom.layerWebCrypto)

/** Some secret stores keep a PEM on one line, its newlines written as the characters `\n`. */
const restoreNewlines = (pem: string): string => pem.replace(/(?:\\r)?\\n/g, "\n")

const readPkcs8 = (pem: string) => {
  const format = pem.includes("-----BEGIN RSA ") ? KeyFormat.pkcs1 : KeyFormat.pkcs8
  return Effect.flatMap(KeyFormat.decodePrivate(KeyFormat.pem(format), Signature.rsaPkcs1v15Sha256, pem), Signature.toBytes)
}

const importKey = (pem: string) =>
  readPkcs8(restoreNewlines(pem)).pipe(
    Effect.flatMap((pkcs8) =>
      Effect.promise(() =>
        crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
      )
    ),
    Effect.filterOrFail(
      ({ algorithm }) => "modulusLength" in algorithm && Number(algorithm.modulusLength) >= MIN_MODULUS_BITS,
      () => "short modulus" as const
    ),
    // workers-types widens `type` to `string`; Effect checks the value itself.
    Effect.flatMap((key) =>
      Signature.privateKeyFromCryptoKey(Signature.rsaPkcs1v15Sha256, key as CryptoKey & { readonly type: "private" })
    )
  )

/**
 * Answers a signer of compact JWTs (header `{ alg: "RS256", typ: "JWT" }`) that holds the key. A PEM it
 * cannot use fails with `refuse.key()`, a signature the runtime cannot make with `refuse.sign()`.
 */
export const jwtSigner = <E>(
  pem: string,
  refuse: { readonly key: () => E; readonly sign: () => E }
): Effect.Effect<(payload: string) => Effect.Effect<Redacted.Redacted<string>, E>, E> =>
  Effect.map(sealed(importKey(pem), refuse.key), (key) => {
    const signingKey: PrivateKey = { _tag: "PrivateKey", algorithm: "RS256", kid: undefined, key }
    return (payload) =>
      sealed(Effect.provide(Jws.sign(encoder.encode(payload), signingKey, { typ: "JWT" }), signatures), refuse.sign)
  })
