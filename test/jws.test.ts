import { inspect } from "node:util"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { HeraConfig, HeraError, HeraJws } from "../src/index.js"
import { freshKey, freshKeyWithoutPoint, verifyWithNode } from "./fixtures/p256-keyring.js"

const KEY = "ISSUER_KEYRING"
const signerOf = (ring: string | undefined) => HeraJws.signer(HeraConfig.keyring({ [KEY]: ring }, KEY))

afterEach(() => {
  vi.restoreAllMocks()
})

describe("HeraJws.signer", () => {
  // admits: algorithmic: signing under the first or last listed key, or a kid that names another one, breaks every
  // verifier only after a rotation. node:crypto verifies, with public keys the signer never saw.
  it("signs under the highest version, wherever it is listed, and keeps older tokens verifiable", async () => {
    const [v1, v2, v10] = [freshKey(), freshKey(), freshKey()]
    const before = await Effect.runPromise(signerOf(`v1:${v1.hex}`))
    const old = await Effect.runPromise(before.sign({ payload: "{}", typ: "JWT" }))
    const after = await Effect.runPromise(signerOf(`v2:${v2.hex},v10:${v10.hex},v1:${v1.hex}`))
    const jws = await Effect.runPromise(after.sign({ payload: "{}", typ: "JWT" }))

    expect(after.kid).toBe("v10")
    expect(verifyWithNode(jws, v10.publicKey)?.header).toEqual({ alg: "ES256", kid: "v10", typ: "JWT" })
    expect(verifyWithNode(jws, v2.publicKey)).toBeUndefined()

    const byKid = new Map(after.jwks.keys.map((key) => [key.kid, key]))
    expect([...byKid.keys()]).toEqual(["v2", "v10", "v1"])
    expect(verifyWithNode(jws, byKid.get("v10")!)).toBeDefined()
    expect(verifyWithNode(old, byKid.get("v1")!)?.header).toMatchObject({ kid: "v1" })
  })

  // admits: algorithmic: a verifier that rebuilds canonical JSON needs the exact bytes; a wrong base64url
  // alphabet, padding or a UTF-16 step corrupts only some payloads
  it("signs the payload's UTF-8 bytes unchanged under the caller's typ", async () => {
    const key = freshKey()
    const signer = await Effect.runPromise(signerOf(`v1:${key.hex}`))
    for (const payload of ["", '{"b":1, "a":"é😀"}', "~~~???>>>", "x".repeat(200_000)]) {
      const jws = await Effect.runPromise(signer.sign({ payload, typ: "example+jws" }))
      expect(jws).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{86}$/)
      const verified = verifyWithNode(jws, key.publicKey)
      expect(verified?.payload === payload).toBe(true)
      expect(verified?.header).toEqual({ alg: "ES256", kid: "v1", typ: "example+jws" })
    }
  })

  // admits: boundary-io: a key parser in front of WebCrypto can refuse a key every runtime imports, which takes a
  // working issuer down on upgrade
  it("signs with a key whose PKCS#8 omits the public point", async () => {
    const key = freshKeyWithoutPoint()
    const signer = await Effect.runPromise(signerOf(`v1:${key.hex}`))
    const jws = await Effect.runPromise(signer.sign({ payload: "{}", typ: "JWT" }))
    expect(verifyWithNode(jws, key.publicKey)).toBeDefined()
    expect(verifyWithNode(jws, signer.jwks.keys[0]!)).toBeDefined()
  })

  // admits: boundary-io: Effect rethrows a runtime error whose name it does not know as a defect that holds it, past
  // any typed error mapping; only running it shows that
  it.each(["importKey", "exportKey", "sign"] as const)("drops an unfamiliar runtime error from %s", async (method) => {
    const ring = `v1:${freshKey().hex}`
    const fault = () => Promise.reject(new TypeError("runtime-detail"))
    const program = Effect.flatMap(signerOf(ring), (signer) => signer.sign({ payload: "{}", typ: "JWT" }))
    vi.spyOn(crypto.subtle, method).mockImplementation(fault)
    const exit = await Effect.runPromiseExit(program)
    expect(inspect(exit, { depth: 20, showHidden: true })).not.toContain("runtime-detail")
    const error = await Effect.runPromise(Effect.flip(program))
    expect(error).toMatchObject({ _tag: "HeraConfigError", status: "invalid", envKey: KEY })
    expect(error.cause).toBeUndefined()
  })

  // admits: boundary-io: WebCrypto exports the private `d` beside x and y, and the keys come from it at run time
  it("publishes public members only and exposes no key", async () => {
    const { hex } = freshKey()
    const signer = await Effect.runPromise(signerOf(`v1:${hex}`))
    expect(Object.keys(signer.jwks.keys[0]!).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"])
    expect(Object.keys(signer).sort()).toEqual(["jwks", "kid", "sign"])
    expect(inspect(signer, { depth: 10, showHidden: true })).not.toContain("CryptoKey")
  })

  // admits: boundary-io: what WebCrypto refuses is its own decision, and its error text is not ours; a bad entry
  // that is skipped instead would drop a version from the set
  it.each([
    ["unset", (): string | undefined => undefined, "unconfigured", "is unconfigured"],
    ["not a keyring", () => freshKey().hex, "invalid", "malformed entry"],
    ["not PKCS#8", () => `v1:${"ab".repeat(138)}`, "invalid", "entry v1 is not a P-256 PKCS#8 private key"],
    ["another curve", () => `v1:${freshKey("P-384").hex}`, "invalid", "entry v1 is not a P-256 PKCS#8 private key"],
    ["a bad older entry", () => `v1:${"ab".repeat(138)},v2:${freshKey().hex}`, "invalid", "entry v1 is not"],
    ["a bad current entry", () => `v1:${freshKey().hex},v2:${"ab".repeat(138)}`, "invalid", "entry v2 is not"],
  ])("refuses a keyring that is %s, naming the secret and no key material", async (_, make, status, reason) => {
    const ring = make()
    const error = await Effect.runPromise(Effect.flip(signerOf(ring)))
    expect(error).toMatchObject({ _tag: "HeraConfigError", status, envKey: KEY })
    expect(error.reason).toContain(reason)
    expect(error.cause).toBeUndefined()

    const problem = await HeraError.fromConfigError(error).toResponse().text()
    const rendered = [inspect(error, { depth: 10, showHidden: true }), JSON.stringify(error), String(error.stack), problem].join("\n")
    for (const entry of ring?.split(",") ?? []) {
      const hex = entry.replace(/^v\d+:/, "")
      for (let at = 0; at + 16 <= hex.length; at += 16) expect(rendered).not.toContain(hex.slice(at, at + 16))
    }
  })
})
