import { describe, expect, it } from "vitest"
import { Hera, withJurisdiction } from "../src/index"
import * as DurableObjectSubpath from "../src/server/durable-object/index"
import * as ServerBarrel from "../src/server/index"

describe("withJurisdiction public export", () => {
  // admits: integration: the root, /server, /durable-object and Hera paths resolving to different functions or none
  it("is one function on every public path", () => {
    expect(typeof withJurisdiction).toBe("function")
    expect([Hera.withJurisdiction, ServerBarrel.withJurisdiction, DurableObjectSubpath.withJurisdiction]).toEqual([
      withJurisdiction,
      withJurisdiction,
      withJurisdiction,
    ])
  })

  // admits: boundary-io: a direct caller getting the unpinned namespace when asking for a pin, or a pin it never asked for
  it("returns the platform's pinned namespace, and the caller's own without a jurisdiction", () => {
    const pinned = {} as unknown as DurableObjectNamespace<undefined>
    const namespace = {
      jurisdiction: (j: string) => (j === "us" ? pinned : undefined),
    } as unknown as DurableObjectNamespace<undefined>
    expect(withJurisdiction(namespace, { jurisdiction: "us" })).toBe(pinned)
    expect(withJurisdiction(namespace)).toBe(namespace)
  })
})
