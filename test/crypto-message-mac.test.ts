import { inspect } from "node:util"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import { afterEach, describe, expect, it, vi } from "vitest"
import { HeraError, HeraMac, type HeraMacKey, Keyring } from "@sibylline-labs/hera/core"

// RFC 4231, test case 2.
const KEY = "Jefe"
const MESSAGE = "what do ya want for nothing?"
const DIGEST_HEX = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
const TOKEN = Buffer.from(DIGEST_HEX, "hex").toString("base64url")

const entry = (versionNumber: number, key: string) => ({
  version: `v${versionNumber}`,
  versionNumber,
  key: new TextEncoder().encode(key),
})
const sign = (key: HeraMacKey, message: string | Uint8Array) => Effect.runPromise(HeraMac.sign(key, message))
const verify = (key: HeraMacKey, message: string | Uint8Array, token: string) =>
  Effect.runPromise(HeraMac.verify(key, message, token))

afterEach(() => {
  vi.restoreAllMocks()
})

describe("HeraMac", () => {
  // admits: algorithmic: a wrong hash, a cut digest, a padded token, or a key or message read as
  // anything but its bytes; the digest is runtime data no type sees
  it.each<[string, HeraMacKey, string | Uint8Array]>([
    ["a string key and message", KEY, MESSAGE],
    ["a redacted key", Redacted.make(KEY), MESSAGE],
    ["a key with the newline a secret store adds", `${KEY}\n`, MESSAGE],
    ["a message as bytes", KEY, new TextEncoder().encode(MESSAGE)],
  ])("signs and verifies the published RFC 4231 vector with %s", async (_label, key, message) => {
    expect(await sign(key, message)).toBe(TOKEN)
    expect(await verify(key, message, TOKEN)).toBe(true)
  })

  // admits: algorithmic: the decoder reads the padded, newline-ended and respelled tokens as the
  // right 32 bytes, so a check of the bytes alone accepts them
  it.each([
    ["a wrong message", KEY, `${MESSAGE} `, TOKEN],
    ["a wrong key", "jefe", MESSAGE, TOKEN],
    ["a token cut by one character", KEY, MESSAGE, TOKEN.slice(0, -1)],
    ["a token cut to 16 bytes", KEY, MESSAGE, TOKEN.slice(0, 22)],
    ["a padded token", KEY, MESSAGE, `${TOKEN}=`],
    ["a token with a trailing newline", KEY, MESSAGE, `${TOKEN}\n`],
    ["a last character that decodes to the same bytes", KEY, MESSAGE, `${TOKEN.slice(0, -1)}N`],
    ["a token with an extra byte", KEY, MESSAGE, `${TOKEN}AA`],
    ["the digest in hex", KEY, MESSAGE, DIGEST_HEX],
    ["an empty token", KEY, MESSAGE, ""],
  ])("refuses %s", async (_label, key, message, token) => {
    expect(await verify(key, message, token)).toBe(false)
  })

  // admits: boundary-io: a `===` or a byte loop over two digests gives every right answer and leaks
  // how many leading bytes matched; only the runtime call shows which one decided
  it("answers what crypto.subtle.verify answers", async () => {
    const real = crypto.subtle.verify.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "verify").mockImplementation(async (...args) => !(await real(...args)))
    expect(await verify(KEY, MESSAGE, TOKEN)).toBe(false)
    expect(await verify(KEY, "another message", TOKEN)).toBe(true)
  })

  // admits: algorithmic: a ring that verifies only its current key breaks every token at a rotation,
  // and one that stops at the first match tells by its timing which key matched
  it("signs under a ring's highest version and verifies under every entry, with no early exit", async () => {
    const ring = new Keyring([entry(1, "old"), entry(3, "current"), entry(2, "middle")])
    expect(await sign(Redacted.make(ring), MESSAGE)).toBe(await sign("current", MESSAGE))

    const tokens = await Promise.all(["old", "middle", "current", "retired"].map((key) => sign(key, MESSAGE)))
    const subtleVerify = vi.spyOn(crypto.subtle, "verify")
    const verdicts: Array<boolean> = []
    for (const token of tokens) verdicts.push(await verify(ring, MESSAGE, token))
    expect(verdicts).toEqual([true, true, true, false])
    expect(subtleVerify).toHaveBeenCalledTimes(4 * ring.size)
  })

  // admits: algorithmic: an unset key that signs makes a token anyone can forge, and one that only
  // answers `false` hides a missing secret behind refused tokens
  it.each<[string, HeraMacKey]>([
    ["an empty string", ""],
    ["a lone newline", "\n"],
    ["a redacted empty string", Redacted.make("")],
  ])("fails with 503 secret_unconfigured when the key is %s", async (_label, key) => {
    const calls: ReadonlyArray<Effect.Effect<unknown, HeraError>> = [
      HeraMac.sign(key, MESSAGE),
      HeraMac.verify(key, MESSAGE, "malformed"),
    ]
    for (const call of calls) {
      const error = await Effect.runPromise(Effect.flip(call))
      expect(error).toBeInstanceOf(HeraError)
      expect(error).toMatchObject({ code: "secret_unconfigured", status: 503 })
    }
  })

  // admits: boundary-io: the key goes into these calls, and a runtime's own error text may describe its input
  it.each(["importKey", "sign", "verify"] as const)("drops the runtime's own error when %s faults", async (method) => {
    vi.spyOn(crypto.subtle, method).mockRejectedValue(new TypeError("runtime-detail"))
    // A key no other test imports, so a cached import cannot answer for it.
    const key = `fault-${method}`
    const call: Effect.Effect<unknown, HeraError> =
      method === "verify" ? HeraMac.verify(key, MESSAGE, TOKEN) : HeraMac.sign(key, MESSAGE)
    const exit = await Effect.runPromiseExit(call)
    if (!Exit.isFailure(exit)) throw new Error("expected a failure")
    expect(Cause.hasDies(exit.cause)).toBe(true)
    expect(inspect(exit.cause, { depth: 10, showHidden: true })).not.toContain("runtime-detail")
  })
})
