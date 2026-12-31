/**
 * `HeraMac`: an HMAC-SHA-256 over a message the caller builds, as a token that fits in a URL path.
 *
 * Invariants:
 *  - A token is the whole digest in unpadded base64url: 43 characters, one spelling. The decoder
 *    also reads a padded, newline-ended or respelled token as the same bytes, so a token must
 *    re-encode to itself. That compare holds two forms of the caller's own token and no secret.
 *  - Digests are compared only by `hmacVerifyEach` (`crypto.subtle.verify`), which is constant time,
 *    never by `===` or a byte loop. Every key is verified (no early exit), so the timing does not say
 *    which one matched.
 *  - An unset key is the one typed failure, read before the token: it never signs, and it never looks
 *    like a wrong token. A fault of the runtime's crypto is a defect without the runtime's text.
 */
import * as Effect from "effect/Effect"
import { Base64Url } from "effect/encoding"
import * as Result from "effect/Result"
import { HeraError } from "../errors/index.js"
import { fn } from "../fn/index.js"
import { hmacSha256Chain, hmacVerifyEach } from "./hera-crypto.js"
import { type HeraMacKey, type MacKeys, macKeys } from "./mac-key.js"

const DIGEST_BYTES = 32

const keysOf = (key: HeraMacKey): Effect.Effect<MacKeys, HeraError> => {
  const keys = macKeys(key)
  return keys === undefined
    ? Effect.fail(HeraError.serviceUnavailable("Required secret is unconfigured", { code: "secret_unconfigured" }))
    : Effect.succeed(keys)
}

/** The digest a well-formed token carries, or `undefined`. */
function digestOf(token: string): Uint8Array | undefined {
  const bytes = Result.getOrUndefined(Base64Url.decode(token))
  return bytes?.byteLength === DIGEST_BYTES && Base64Url.encode(bytes) === token ? bytes : undefined
}

/**
 * The token for `message` under `key`, or under the current version of a keyring. A string message
 * is signed as its UTF-8 bytes. Fails with `503 secret_unconfigured` when `key` is unset.
 */
const sign: (key: HeraMacKey, message: string | Uint8Array) => Effect.Effect<string, HeraError> = fn("HeraMac.sign")(
  function* (key: HeraMacKey, message: string | Uint8Array) {
    const { current } = yield* keysOf(key)
    return Base64Url.encode(yield* hmacSha256Chain(current, [message]))
  }
)

/**
 * Whether `token` is the token for `message` under `key`, or under any version of a keyring,
 * compared in constant time. Fails with `503 secret_unconfigured` when `key` is unset.
 */
const verify: (
  key: HeraMacKey,
  message: string | Uint8Array,
  token: string
) => Effect.Effect<boolean, HeraError> = fn("HeraMac.verify")(
  function* (key: HeraMacKey, message: string | Uint8Array, token: string) {
    const { all } = yield* keysOf(key)
    const digest = digestOf(token)
    if (digest === undefined) return false
    const data = typeof message === "string" ? new TextEncoder().encode(message) : message
    const verdicts = yield* Effect.forEach(all, (each) =>
      hmacVerifyEach(
        { hash: "SHA-256", key: each, tags: [digest], data },
        () => new Error("The runtime could not verify an HMAC")
      )
    ).pipe(Effect.orDie)
    return verdicts.flat().includes(true)
  }
)

/** Signs a message with an HMAC and verifies the token, for a caller that can only carry a URL. */
export const HeraMac = { sign, verify } as const
