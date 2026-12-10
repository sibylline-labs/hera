import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { HeraCli } from "../src/cli/index"

const VERBS = ["widget publish", "widget show"]
const body = (next: unknown) => ({ id: "w1", _links: { self: { href: "/w1" }, next } })

describe("HeraCli.hal.resolveAction", () => {
  // admits: algorithmic: the argv rendering branches (operands, repeated flags, bare and dropped
  // booleans, numbers) are runtime decisions over `unknown` args no type constrains.
  it("renders an allowed verb and its args as argv words", () => {
    const resolved = HeraCli.hal.resolveAction(
      body({ verb: "widget publish", args: { _: ["w1"], tag: ["a", "b"], dry: true, force: false, ttl: 30 }, why: "ready" }),
      { verbs: VERBS },
    )
    expect(Result.isSuccess(resolved) && resolved.success).toMatchObject({
      rel: "next",
      verb: "widget publish",
      argv: ["widget", "publish", "w1", "--tag=a", "--tag=b", "--dry", "--ttl=30"],
      why: "ready",
    })
  })

  // admits: algorithmic: each fail-closed refusal is a runtime branch over an untrusted body; an
  // injection-shaped link must never reach argv.
  it.each([
    ["no_links", { id: "w1" }],
    ["no_links", "not an object"],
    ["invalid_links", body({ verb: "widget publish; rm -rf ~" })],
    ["no_rel", { _links: { self: { href: "/w1" } } }],
    ["not_verb", body({ href: "https://example.com/next" })],
    ["not_verb", body({ tool: "widgets_publish" })],
    ["verb_not_allowed", body({ verb: "widget delete" })],
    ["invalid_arg", body({ verb: "widget publish", args: { _: ["--all"] } })],
    ["invalid_arg", body({ verb: "widget publish", args: { "x;y": "1" } })],
    ["invalid_arg", body({ verb: "widget publish", args: { meta: { nested: true } } })],
    ["invalid_arg", body({ verb: "widget publish", args: { n: null } })],
  ] as const)("refuses %s", (reason, input) => {
    const resolved = HeraCli.hal.resolveAction(input, { verbs: VERBS })
    expect(Result.isFailure(resolved) && resolved.failure.reason).toBe(reason)
  })

  // admits: algorithmic: `rel` selects a namespaced extension rel instead of `next`.
  it("follows a named namespaced rel", () => {
    const resolved = HeraCli.hal.resolveAction(
      { _links: { "acme:override": { verb: "widget show", args: { id: "w1" } } } },
      { verbs: VERBS, rel: "acme:override" },
    )
    expect(Result.isSuccess(resolved) && resolved.success.argv).toEqual(["widget", "show", "--id=w1"])
  })
})

describe("HeraCli.hal.respond", () => {
  // admits: algorithmic: the isJson branch decides whether links reach output at all.
  it("shapes links only for --json output", () => {
    const links = { next: { verb: "widget show" } }
    expect(HeraCli.hal.respond({ isJson: false }, { id: "w1" }, links)).toEqual({ id: "w1" })
    expect(HeraCli.hal.respond({ isJson: true }, { id: "w1" }, links, { mode: "next" })).toEqual({
      id: "w1",
      _links: { next: { verb: "widget show" } },
    })
  })
})
