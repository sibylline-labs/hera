import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { sha256HexSync } from "../src/testing/dst/obligations/shared/sha256"

const webCryptoHex = async (text: string): Promise<string> =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex")

/** Any UTF-16 code units, weighted to surrogates, so most strings hold an unpaired one. */
const codeUnits = fc
  .array(fc.oneof(fc.integer({ min: 0xd800, max: 0xdfff }), fc.integer({ min: 0, max: 0xffff }), fc.integer({ min: 0, max: 0x7f })), {
    maxLength: 200,
  })
  .map((units) => String.fromCharCode(...units))

describe("sha256HexSync", () => {
  // admits: algorithmic: a hand-written digest, or an encoder that keeps a lone surrogate, gives an obligation an id no other tool computes
  it("digests any string as TextEncoder and Web Crypto do", async () => {
    const text = fc.oneof(codeUnits, fc.string({ unit: "binary", maxLength: 200 }))
    await fc.assert(
      fc.asyncProperty(text, async (value) => {
        expect(sha256HexSync(value)).toBe(await webCryptoHex(value))
      }),
      { numRuns: 500, examples: [[""], ["\ud800"], ["\udc00\ud800"], ["x".repeat(55)], ["x".repeat(56)], ["x".repeat(64)]] }
    )
  })
})
