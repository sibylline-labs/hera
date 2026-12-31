import { describe, expect, it } from "vitest"
import { HeraSchema, mintPrefixed, mintUlid, ulidFrom } from "../src/core/schema/index.js"

const BYTES = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 255)

describe("ULID mint", () => {
  // admits: algorithmic: bit order and time encoding decide which id a content digest names
  it("encodes a fixed time and randomness big-endian, ignoring bytes past the tenth", () => {
    expect(ulidFrom(1767225600000, BYTES)).toBe("01KDVDNA001CR5AYMZRKMGWCTR")
    expect(ulidFrom(1767225600000, BYTES.subarray(0, 10))).toBe("01KDVDNA001CR5AYMZRKMGWCTR")
    expect(ulidFrom(-5, new Uint8Array(10).fill(255))).toBe("0000000000ZZZZZZZZZZZZZZZZ")
  })

  // admits: algorithmic: short randomness must throw, not zero-fill into colliding ids
  it("refuses fewer than ten bytes", () => {
    expect(() => ulidFrom(0, new Uint8Array(9))).toThrow(RangeError)
  })

  // admits: integration: a consumer's own brand must accept what the mint returns
  it("mints ids a consumer brandedId accepts, stamped with the given clock", () => {
    const LeaseId = HeraSchema.brandedId("LeaseId", /^lease_[0-9A-HJKMNP-TV-Z]{26}$/u)
    const id = LeaseId.make(mintPrefixed("lease", 1767225600000))
    expect(id.slice(0, 16)).toBe("lease_01KDVDNA00")
    expect(mintUlid(1767225600000).slice(0, 10)).toBe("01KDVDNA00")
    expect(mintPrefixed("lease", 0)).not.toBe(mintPrefixed("lease", 0))
  })
})
