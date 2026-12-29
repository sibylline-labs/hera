import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { type HalActionLink, HeraHal } from "../src/core/hal/index"

const CANDIDATES = {
  publish: { verb: "widget publish", args: { id: "w1" }, why: "The draft is ready." },
  show: { href: "/v1/widgets/w1" },
}

/** What decoded JSON or a cast hands the resolver: an answer its type rules out. */
const untyped = (answer: unknown) => () => Effect.succeed(answer as "publish")

const resolve = (choose: Parameters<typeof HeraHal.resolveNext<keyof typeof CANDIDATES, unknown, never>>[0]["choose"]) =>
  Effect.runPromise(HeraHal.resolveNext({ candidates: CANDIDATES, fallback: "show", choose, timeoutMs: 20 }))

describe("HeraHal.resolveNext", () => {
  // admits: algorithmic: the chooser sees keys and reasons only, and the caller's own link comes back.
  it("answers the chosen candidate's link and shows the chooser no link", async () => {
    let seen: unknown
    const next = await resolve((criteria) => {
      seen = criteria
      return Effect.succeed("publish")
    })
    expect(next).toEqual({ source: "chosen", key: "publish", link: CANDIDATES.publish })
    expect(seen).toEqual({ publish: "The draft is ready.", show: "show" })
  })

  // admits: algorithmic: one branch per way a chooser can fail to answer; the last rows are keys and
  // links the type forbids, which only the run-time own-key check stops.
  it.each<[string, Parameters<typeof resolve>[0]]>([
    ["timeout", () => Effect.never],
    ["failed", () => Effect.fail("down")],
    ["defect", () => Effect.die(new Error("boom"))],
    [
      "defect",
      () => {
        throw new Error("boom")
      },
    ],
    ["declined", () => Effect.succeed(undefined)],
    ["unknown_key", untyped("delete")],
    ["unknown_key", untyped("constructor")],
    ["unknown_key", untyped("__proto__")],
    ["unknown_key", untyped({ href: "https://evil.example" })],
    ["unknown_key", untyped(["publish"])],
  ])("answers the static fallback on %s", async (reason, choose) => {
    expect(await resolve(choose)).toEqual({ source: "fallback", key: "show", link: CANDIDATES.show, reason })
  })

  // admits: algorithmic: a map built at run time may be empty or lack the fallback, and the shaped
  // response must then carry no `next` at all.
  it("answers no link when the fallback is not a candidate, and skips the chooser with none to offer", async () => {
    const hydrated: Record<string, HalActionLink> = {}
    const none = await Effect.runPromise(
      HeraHal.resolveNext({ candidates: hydrated, fallback: "toString", choose: () => Effect.die("not called") })
    )
    expect(none).toEqual({ source: "fallback", key: undefined, link: undefined, reason: "no_candidates" })
    expect(HeraHal.shapeResponse({ id: "w1" }, { next: none.link })).toEqual({ id: "w1" })
  })
})
