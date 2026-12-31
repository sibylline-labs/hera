/**
 * Hera's one door to `effect/crypto` for digests and MACs. Internal: `HeraMac`,
 * `sha256Hex` and `constantTimeEqual` are the public names.
 *
 * Invariants:
 *  - Bytes and strings go in and come out. `effect/crypto` is unstable, so none of its types may
 *    appear in a signature here.
 *  - Everything runs on the runtime's WebCrypto, never `node:crypto`.
 *  - A tag is compared only by `crypto.subtle.verify`, and every tag is verified with no early exit.
 *  - Every effect that can fail goes through `sealed`.
 */
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

const encoder = new TextEncoder()
const utf8 = (data: Uint8Array | string): Uint8Array => (typeof data === "string" ? encoder.encode(data) : data)

const macs = Layer.provide(Mac.layerWebCrypto, SecureRandom.layerWebCrypto)

const HMACS = { "SHA-256": Mac.hmacSha256, "SHA-384": Mac.hmacSha384, "SHA-512": Mac.hmacSha512 } as const

/**
 * Answers every failure of `effect` with `refuse()` and drops the original, whose text is not ours to
 * vouch for. Defects are included: Effect rethrows a runtime error it does not recognise as one.
 */
export const sealed = <A, E, R, E2>(effect: Effect.Effect<A, E, R>, refuse: () => E2): Effect.Effect<A, E2, R> =>
  effect.pipe(
    Effect.mapError(refuse),
    Effect.catchDefect(() => Effect.fail(refuse()))
  )

/** Lowercase hex SHA-256; a string is hashed as its UTF-8 bytes. */
export const digestSha256Hex = (data: Uint8Array | string): Effect.Effect<string> =>
  Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, utf8(data))).pipe(
    Effect.provide(Digest.layerWebCrypto),
    (hex) => sealed(hex, () => new Error("The runtime could not compute a SHA-256 digest")),
    Effect.orDie
  )

/** HMAC-SHA-256 folded over `parts`: the first is signed under `key`, each later one under the tag before it. */
export const hmacSha256Chain = (key: Uint8Array, parts: ReadonlyArray<Uint8Array | string>): Effect.Effect<Uint8Array> =>
  Mac.Mac.use((mac) =>
    Effect.reduce(parts, () => key, (tag, part) =>
      Effect.flatMap(Mac.key(Mac.hmacSha256, tag), (macKey) => mac.sign(macKey, utf8(part)))
    )
  ).pipe(
    Effect.provide(macs),
    (tag) => sealed(tag, () => new Error("The runtime could not compute an HMAC")),
    Effect.orDie
  )

/** Whether each of `tags` is the HMAC of `data` under `key`, in order. A fault of the runtime fails with `refuse()`. */
export const hmacVerifyEach = <E>(
  input: {
    readonly hash: keyof typeof HMACS
    readonly key: Uint8Array
    readonly tags: ReadonlyArray<Uint8Array>
    readonly data: Uint8Array
  },
  refuse: () => E
): Effect.Effect<ReadonlyArray<boolean>, E> =>
  Mac.Mac.use((mac) =>
    // In sequence: the first verify imports the key and the rest reuse it.
    Effect.flatMap(Mac.key(HMACS[input.hash], input.key), (key) =>
      Effect.forEach(input.tags, (tag) => mac.verify(key, tag, input.data))
    )
  ).pipe(Effect.provide(macs), (verdicts) => sealed(verdicts, refuse))
