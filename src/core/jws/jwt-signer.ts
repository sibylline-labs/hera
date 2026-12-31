/**
 * `HeraJws.rs256JwtSigner`: RS256 JWTs over `{ iat, exp, iss }`, signed with the RSA private key a
 * secret holds as PEM, as a GitHub App authenticates.
 *
 * Invariants:
 *  - `exp - iat` is exactly `lifetimeSeconds`. The skew moves both, so it never lengthens a token past
 *    what the issuer allows.
 *  - The token is a bearer credential for its whole lifetime, so it is `Redacted` from the start.
 *  - A failure names the secret. The runtime's and Effect's own errors are dropped, not attached as a
 *    `cause`: their text is not ours to vouch for.
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { HeraConfigError, type SecretStatus, statusToEffect } from "../config/index.js"
import { fn } from "../fn/index.js"
import { jwtSigner } from "./rs256.js"
import type { HeraJwtClaims, HeraJwtSigner, HeraJwtSignerOptions } from "./types.js"

const DEFAULT_CLOCK_SKEW_SECONDS = 60

interface JwtWindow {
  readonly lifetimeSeconds: number
  readonly clockSkewSeconds: number
}

function resolveWindow(options: HeraJwtSignerOptions): JwtWindow {
  const { lifetimeSeconds, clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS } = options
  if (!Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds <= 0) {
    throw new RangeError("HeraJws: lifetimeSeconds must be a positive whole number")
  }
  if (!Number.isSafeInteger(clockSkewSeconds) || clockSkewSeconds < 0 || clockSkewSeconds >= lifetimeSeconds) {
    throw new RangeError("HeraJws: clockSkewSeconds must be a whole number from 0 to below lifetimeSeconds")
  }
  return { lifetimeSeconds, clockSkewSeconds }
}

const invalid = (envKey: string, detail: string) =>
  new HeraConfigError({ status: "invalid", envKey, reason: `Secret ${envKey} ${detail}` })

const makeSigner = fn("HeraJws.rs256JwtSigner")(function* (status: SecretStatus<string>, window: JwtWindow) {
  const { envKey } = status
  const pem = Redacted.value(yield* statusToEffect(status))
  const signPayload = yield* jwtSigner(pem, {
    key: () => invalid(envKey, "is not an unencrypted RSA private key PEM of 2048 bits or more"),
    sign: () => invalid(envKey, "could not sign"),
  })
  const sign = fn("HeraJws.signJwt")(function* ({ iss }: HeraJwtClaims) {
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000) - window.clockSkewSeconds
    return yield* signPayload(JSON.stringify({ iat, exp: iat + window.lifetimeSeconds, iss }))
  })
  return { sign }
})

/**
 * Imports the key and answers a signer. Takes the status `HeraConfig.secret(env, KEY, Schema.String)`
 * answers, and fails with `HeraConfigError`: `unconfigured` when the secret is unset, `invalid` when it
 * is not such a key. Throws `RangeError` for a lifetime or skew that cannot hold.
 */
export const rs256JwtSigner = (
  status: SecretStatus<string>,
  options: HeraJwtSignerOptions
): Effect.Effect<HeraJwtSigner, HeraConfigError> => makeSigner(status, resolveWindow(options))
