import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { type HalLinks, HeraHal, parseLinksMode, shapeHalLinks, shapeHalResponse } from "../src/core/hal/index"

const LINKS: HalLinks = {
  self: { href: "/v1/widgets/w1" },
  docs: { href: "https://docs.example.com/widgets" },
  next: { verb: "widget publish", args: { id: "w1" }, why: "the draft is ready" },
  auth: { href: "https://auth.example.com/device", scopes: ["widgets:write"] },
  support: { href: "https://support.example.com" },
  "acme:skill": { href: "https://docs.example.com/skills/widgets" },
}

const TERMINAL: HalLinks = { self: { href: "/v1/widgets/w1" }, docs: { href: "https://docs.example.com" } }

describe("shapeHalLinks mode table", () => {
  // admits: algorithmic: six mode × isError × suppress branches decide which rels survive; no type
  // can see which optional rels are present at runtime.
  it.each([
    ["full", {}, Object.keys(LINKS)],
    ["full", { isError: true }, Object.keys(LINKS)],
    ["next", {}, ["next", "auth"]],
    ["next", { isError: true }, ["next", "auth"]],
    ["none", {}, undefined],
    ["none", { isError: true }, ["next", "auth"]],
    ["none", { isError: true, suppressErrorLinks: true }, undefined],
  ] as const)("mode %s %o", (mode, flags, rels) => {
    const shaped = shapeHalLinks(LINKS, { mode, ...flags })
    expect(shaped === undefined ? undefined : Object.keys(shaped)).toEqual(rels)
  })
})

describe("shapeHalResponse", () => {
  // admits: algorithmic: `_links: {}` versus an absent key is a runtime distinction the payload
  // savings depend on, and non-mutation of both inputs is not visible to `readonly` at runtime.
  it("omits _links on a terminal call in next mode, drops undefined rels, and mutates nothing", () => {
    const payload = { id: "w1", _links: { self: { href: "/stale" } } }
    const links = { ...TERMINAL, next: undefined }
    const snapshot = JSON.stringify([payload, links])

    const terminal = shapeHalResponse(payload, links, { mode: "next" })
    expect(terminal).toEqual({ id: "w1" })
    expect("_links" in terminal).toBe(false)

    const full = shapeHalResponse(payload, links)
    expect(full._links).toEqual(TERMINAL)
    expect(Object.keys(full._links ?? {})).not.toContain("next")
    expect(JSON.stringify([payload, links])).toBe(snapshot)
  })
})

describe("parseLinksMode", () => {
  // admits: algorithmic: the absent → default and unknown → undefined (fail closed) branches.
  it("defaults absent, ignores case and space, refuses unknown", () => {
    expect([undefined, null, "", " "].map(parseLinksMode)).toEqual(["full", "full", "full", "full"])
    expect(parseLinksMode(" Next ")).toBe("next")
    expect(parseLinksMode("NONE")).toBe("none")
    expect(parseLinksMode("minimal")).toBeUndefined()
  })
})

describe("HeraHal.decodeLinks", () => {
  // admits: boundary-io: untrusted parsed JSON; the verb pattern and the namespaced-rel rule are
  // runtime checks inside the schema, and stripping (not failing) unknown rels is decoder behaviour.
  it("strips unknown rels, keeps namespaced ones, refuses shell text in a verb", () => {
    const ok = HeraHal.decodeLinks({ next: { verb: "yak issue" }, bogus: { href: "/x" }, "acme:skill": { href: "/s" } })
    expect(Result.isSuccess(ok) && ok.success).toEqual({ next: { verb: "yak issue" }, "acme:skill": { href: "/s" } })
    for (const verb of ["deploy; rm -rf /", "deploy $(id)", "deploy\nid", " deploy", "deploy  now"]) {
      expect(Result.isFailure(HeraHal.decodeLinks({ next: { verb } })), verb).toBe(true)
    }
    expect(Result.isFailure(HeraHal.decodeLinks({ "acme:skill": 5 }))).toBe(true)
  })
})
