import { inspect } from "node:util"
import { describe, expect, it, vi } from "vitest"
import { constantTimeEqual, sha256Hex } from "@sibylline-labs/hera/core"

describe("sha256Hex", () => {
  // admits: algorithmic: a dropped leading zero in a hex byte, or a string hashed as anything but
  // its UTF-8 bytes; the digest is runtime data no type sees
  it("answers the published SHA-256 of a string and of its bytes", async () => {
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    expect(await sha256Hex("abc")).toBe(abc)
    expect(await sha256Hex(new Uint8Array([0x61, 0x62, 0x63]))).toBe(abc)
  })

  // admits: boundary-io: the digest runs over a secret, and a runtime's own error text may describe its input
  it("rejects without the runtime's own error", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new TypeError("runtime-detail"))
    const failure = await sha256Hex("token").then(() => undefined, (error: unknown) => error)
    digest.mockRestore()
    expect(failure).toBeInstanceOf(Error)
    expect(inspect(failure, { depth: 10, showHidden: true })).not.toContain("runtime-detail")
  })
})

describe("constantTimeEqual", () => {
  // admits: algorithmic: a loop that skips an end, takes a prefix for a match, throws on a length
  // mismatch, or folds two different strings together by encoding them first
  it.each([
    ["the same string", "a1b2c3", "a1b2c3", true],
    ["two empty strings", "", "", true],
    ["a first character that differs", "a1b2c3", "b1b2c3", false],
    ["a last character that differs", "a1b2c3", "a1b2c4", false],
    ["two differences that cancel out under XOR", "ab", "ba", false],
    ["a prefix", "a1b2c3", "a1b2", false],
    ["an extension", "a1b2", "a1b2c3", false],
    ["an empty string against a token", "", "a1b2c3", false],
    ["another case", "a1b2c3", "A1B2C3", false],
    ["a lone surrogate against U+FFFD", "\ud800", "\ufffd", false],
  ])("compares %s", (_label, a, b, equal) => {
    expect(constantTimeEqual(a, b)).toBe(equal)
  })
})
