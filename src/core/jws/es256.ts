/**
 * The ES256 door to `effect/jose`, beside `rs256.ts`, over a P-256 PKCS#8 key. `effect/jose` is
 * unstable, so none of its types may appear in a signature here.
 *
 * WebCrypto imports the key, not `Jwk.importPkcs8`: that one refuses a key whose PKCS#8 omits the
 * optional public point, which every runtime imports, and keeps the private key as bytes.
 */
import * as KeyFormat from "effect/crypto/KeyFormat"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Signature from "effect/crypto/Signature"
import * as Effect from "effect/Effect"
import type { PrivateKey } from "effect/jose/Jwk"
import * as Jws from "effect/jose/Jws"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { sealed } from "../crypto/hera-crypto.js"
import type { HeraJwsPublicJwk, HeraJwsSignInput } from "./types.js"

const encoder = new TextEncoder()
const signatures = Layer.provide(Signature.layerWebCrypto, SecureRandom.layerWebCrypto)

const importKey = (pkcs8: Uint8Array, extractable: boolean) =>
  Effect.flatMap(
    Effect.promise(() =>
      crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8), { name: "ECDSA", namedCurve: "P-256" }, extractable, ["sign"])
    ),
    // workers-types widens `type` to `string`; Effect checks the value itself.
    (key) => Signature.privateKeyFromCryptoKey(Signature.ecdsaP256, key as CryptoKey & { readonly type: "private" })
  )

const publicMembers = (pkcs8: Uint8Array) => {
  const publicKey = Effect.flatMap(importKey(pkcs8, true), (key) =>
    Signature.Signature.use((signature) => signature.publicKeyOf(key))
  )
  return Effect.flatMap(publicKey, (key) => KeyFormat.encode(KeyFormat.jwk, key))
}

/** The public half of a P-256 PKCS#8 key. Fails with `refuse()` for any other key. */
export const publicJwk = <E>(kid: string, pkcs8: Uint8Array, refuse: () => E): Effect.Effect<HeraJwsPublicJwk, E> =>
  sealed(Effect.provide(publicMembers(pkcs8), signatures), refuse).pipe(
    Effect.flatMap(({ x, y }) =>
      x === undefined || y === undefined
        ? Effect.fail(refuse())
        : Effect.succeed({ kty: "EC", crv: "P-256", x, y, kid, alg: "ES256", use: "sig" })
    )
  )

/**
 * Imports the key that signs, so that it can never be exported again, and answers a compact JWS
 * (RFC 7515) signer that holds it. A key it cannot import fails with `refuse.key()`, a signature the
 * runtime cannot make with `refuse.sign()`.
 */
export const compactSigner = <E>(
  kid: string,
  pkcs8: Uint8Array,
  refuse: { readonly key: () => E; readonly sign: () => E }
): Effect.Effect<(input: HeraJwsSignInput) => Effect.Effect<string, E>, E> =>
  Effect.map(sealed(importKey(pkcs8, false), refuse.key), (key) => {
    const signingKey: PrivateKey = { _tag: "PrivateKey", algorithm: "ES256", kid, key }
    return ({ payload, typ }) =>
      sealed(
        Jws.sign(encoder.encode(payload), signingKey, { typ }).pipe(Effect.map(Redacted.value), Effect.provide(signatures)),
        refuse.sign
      )
  })
