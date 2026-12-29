/**
 * `HeraJws.signer`: compact ES256 JWS under the current version of a `HeraConfig.keyring`.
 *
 * Invariants:
 *  - The highest version signs and `kid` is its version string. Every version is in `jwks`, so a
 *    token signed before a rotation still verifies.
 *  - One entry that is not a P-256 PKCS#8 key fails the whole signer: a set that silently lost a
 *    version would refuse tokens that version signed.
 *  - Keys import when the effect runs. The signing key is not extractable and never leaves the
 *    closure.
 *  - A failure names the secret and the version. The runtime's own error is dropped, not attached
 *    as a `cause`: its text is not ours to vouch for.
 */
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { HeraConfigError, type Keyring, type SecretStatus, statusToEffect } from "../config/index.js"
import { fn } from "../fn/index.js"
import { signCompact } from "./compact.js"
import { publicJwk, signingKey } from "./keys.js"
import type { HeraJwsPublicJwk, HeraJwsSigner, HeraJwsSignInput } from "./types.js"

const invalid = (envKey: string, detail: string) =>
  new HeraConfigError({ status: "invalid", envKey, reason: `Secret ${envKey} ${detail}` })

const notP256 = (envKey: string, version: string) =>
  invalid(envKey, `keyring entry ${version} is not a P-256 PKCS#8 private key`)

/**
 * Imports the keyring's keys and answers a signer. Takes the status `HeraConfig.keyring(env, KEY)`
 * answers, and fails with `HeraConfigError`: `unconfigured` when the secret is unset, `invalid` when
 * it or any entry is malformed.
 */
export const signer: (status: SecretStatus<Keyring>) => Effect.Effect<HeraJwsSigner, HeraConfigError> = fn(
  "HeraJws.signer"
)(function* (status: SecretStatus<Keyring>) {
  const { envKey } = status
  const ring = Redacted.value(yield* statusToEffect(status))
  const keys: Array<HeraJwsPublicJwk> = []
  for (const { version, key } of ring.entries) {
    const jwk = yield* Effect.tryPromise({
      try: () => publicJwk(version, key),
      catch: () => notP256(envKey, version),
    })
    if (jwk === undefined) return yield* Effect.fail(notP256(envKey, version))
    keys.push(jwk)
  }
  const kid = ring.currentVersion
  const current = yield* Effect.tryPromise({
    try: () => signingKey(ring.currentKey),
    catch: () => notP256(envKey, kid),
  })
  const sign = fn("HeraJws.sign")((input: HeraJwsSignInput) =>
    Effect.tryPromise({
      try: () => signCompact(current, kid, input),
      catch: () => invalid(envKey, `keyring entry ${kid} could not sign`),
    })
  )
  return { kid, jwks: { keys }, sign }
})
