import { inspect } from "node:util"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { TestClock } from "effect/testing"
import { afterEach, describe, expect, it, vi } from "vitest"
import { HeraConfig, HeraError, HeraJws } from "../src/index.js"
import { freshEcPem, freshRsa, verifyRs256 } from "./fixtures/rsa-pem.js"

const KEY = "APP_PRIVATE_KEY"
const NOW_S = 1_800_000_000
const rsa = freshRsa()
const other = freshRsa()

const signerOf = (pem: string | undefined, options = { lifetimeSeconds: 600 }) =>
  HeraJws.rs256JwtSigner(HeraConfig.secret({ [KEY]: pem }, KEY, Schema.String), options)
const tokenOf = (pem: string | undefined, options?: { lifetimeSeconds: number; clockSkewSeconds?: number }) =>
  Effect.flatMap(signerOf(pem, options), (signer) => signer.sign({ iss: "12345" }))

afterEach(() => {
  vi.restoreAllMocks()
})

describe("HeraJws.rs256JwtSigner", () => {
  // admits: boundary-io: the PEM and DER parsers in front of WebCrypto; node:crypto writes each key and verifies
  it.each(["pkcs1", "pkcs8"] as const)("a token from a %s PEM verifies, and only against its own key", async (form) => {
    const token = Redacted.value(await Effect.runPromise(tokenOf(rsa[form])))
    expect(verifyRs256(token, rsa.publicKey)?.header).toEqual({ alg: "RS256", typ: "JWT" })
    expect(verifyRs256(token, other.publicKey)).toBeUndefined()
  })

  // admits: boundary-io: secret stores rewrite newlines, and Effect's PEM reader refuses the escaped form
  it.each([
    ["\\n", "pkcs1"],
    ["\\n", "pkcs8"],
    ["\\r\\n", "pkcs1"],
    ["\r\n", "pkcs1"],
  ] as const)("reads a PEM whose newlines are %j (%s)", async (newline, form) => {
    const token = await Effect.runPromise(tokenOf(rsa[form].replaceAll("\n", newline)))
    expect(verifyRs256(Redacted.value(token), rsa.publicKey)).toBeDefined()
  })

  // admits: algorithmic: an `exp` counted from now, not from the backdated `iat`, outlives the issuer's cap by the skew
  it.each([
    [{ lifetimeSeconds: 600 }, { iat: NOW_S - 60, exp: NOW_S + 540 }],
    [{ lifetimeSeconds: 600, clockSkewSeconds: 0 }, { iat: NOW_S, exp: NOW_S + 600 }],
    [{ lifetimeSeconds: 300, clockSkewSeconds: 10 }, { iat: NOW_S - 10, exp: NOW_S + 290 }],
  ])("under %j sets whole-second iat and exp from the clock", async (options, window) => {
    const token = await Effect.runPromise(
      Effect.andThen(TestClock.setTime(NOW_S * 1000 + 999), tokenOf(rsa.pkcs8, options)).pipe(Effect.provide(TestClock.layer()))
    )
    expect(verifyRs256(Redacted.value(token), rsa.publicKey)?.claims).toEqual({ ...window, iss: "12345" })
  })

  // admits: algorithmic: the options are plain numbers, and each of these signs a token that is dead or malformed
  it.each([
    { lifetimeSeconds: 0 },
    { lifetimeSeconds: 0.5 },
    { lifetimeSeconds: Number.NaN },
    { lifetimeSeconds: 600, clockSkewSeconds: -1 },
    { lifetimeSeconds: 600, clockSkewSeconds: 1.5 },
    { lifetimeSeconds: 60 },
  ])("throws RangeError for %j", (options) => {
    expect(() => signerOf(rsa.pkcs8, options)).toThrow(RangeError)
  })

  // admits: boundary-io: what WebCrypto accepts is its own decision (it signs with 1024 bits), and its error text and
  // Effect's are not ours
  it.each([
    ["unset", (): string | undefined => undefined, "unconfigured"],
    ["not a PEM", () => Buffer.from(rsa.pkcs8).toString("base64"), "invalid"],
    ["a truncated PEM", () => rsa.pkcs1.split("\n").toSpliced(8, 6).join("\n"), "invalid"],
    ["two keys", () => rsa.pkcs8 + other.pkcs8, "invalid"],
    ["an encrypted PEM", () => rsa.encrypted, "invalid"],
    ["an EC key", freshEcPem, "invalid"],
    ["a 1024-bit key", () => freshRsa(1024).pkcs8, "invalid"],
  ])("refuses %s, naming the secret and no key material", async (_, make, status) => {
    const pem = make()
    const error = await Effect.runPromise(Effect.flip(signerOf(pem)))
    expect(error).toMatchObject({ _tag: "HeraConfigError", status, envKey: KEY })
    if (status === "invalid") expect(error.reason).toBe(`Secret ${KEY} is not an unencrypted RSA private key PEM of 2048 bits or more`)
    expect(error.cause).toBeUndefined()

    const problem = await HeraError.fromConfigError(error).toResponse().text()
    const rendered = [inspect(error, { depth: 10, showHidden: true }), JSON.stringify(error), String(error.stack), problem].join("\n")
    for (const line of (pem ?? "").split("\n")) {
      for (let at = 0; at + 16 <= line.length; at += 16) expect(rendered).not.toContain(line.slice(at, at + 16))
    }
  })

  // admits: boundary-io: Effect rethrows a runtime error whose name it does not know as a defect that holds it, past
  // any typed error mapping; only running it shows that
  it.each(["importKey", "exportKey", "sign"] as const)("drops an unfamiliar runtime error from %s", async (method) => {
    vi.spyOn(crypto.subtle, method).mockImplementation(() => Promise.reject(new TypeError("runtime-detail")))
    const exit = await Effect.runPromiseExit(tokenOf(rsa.pkcs1))
    expect(inspect(exit, { depth: 20, showHidden: true })).not.toContain("runtime-detail")
    const error = await Effect.runPromise(Effect.flip(tokenOf(rsa.pkcs1)))
    expect(error).toMatchObject({ _tag: "HeraConfigError", status: "invalid", envKey: KEY })
    expect(error.cause).toBeUndefined()
  })

  // admits: boundary-io: reading the PEM needs an extractable key, so only the runtime's own key object shows that the
  // one that signs is not that one
  it("signs with a key that cannot be exported, and exposes neither key nor token", async () => {
    const sign = vi.spyOn(crypto.subtle, "sign")
    const signer = await Effect.runPromise(signerOf(rsa.pkcs1))
    const token = await Effect.runPromise(signer.sign({ iss: "12345" }))
    expect(sign.mock.calls.map(([, key]) => key.extractable)).toEqual([false])
    expect(Object.keys(signer)).toEqual(["sign"])
    expect(inspect([signer, token], { depth: 10, showHidden: true })).not.toMatch(/CryptoKey|eyJ/)
  })
})
