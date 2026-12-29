import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { checkWorkflowValue, isWorkflowEventType, WORKFLOW_MAX_BYTES } from "../src/server/workflow/limits.js"

const HALF = WORKFLOW_MAX_BYTES / 2
const cyclic: Record<string, unknown> = { id: 1 }
cyclic["self"] = cyclic
let deep: unknown = "x"
for (let i = 0; i < 50_000; i += 1) deep = [deep]

describe("checkWorkflowValue", () => {
  // admits: algorithmic: the estimate undercounts a wide string, a view's buffer or a nested value,
  // so an oversize result passes locally and fails in production; or it hangs or overflows the stack.
  it.each([
    ["ASCII just under the cap", "x".repeat(WORKFLOW_MAX_BYTES - 2), "ok"],
    ["ASCII over the cap", "x".repeat(WORKFLOW_MAX_BYTES + 1), "too_large"],
    ["two-byte UTF-8 text", "é".repeat(HALF + 1), "too_large"],
    ["one wide character makes the whole string wide", `${"x".repeat(HALF)}\u4e2d`, "too_large"],
    ["a small view of a large buffer", new Uint8Array(new ArrayBuffer(WORKFLOW_MAX_BYTES), 0, 1), "too_large"],
    ["parts that only together pass the cap", { a: ["x".repeat(HALF)], b: new Map([["k", "x".repeat(HALF)]]) }, "too_large"],
    ["large keys", { ["k".repeat(WORKFLOW_MAX_BYTES)]: 1 }, "too_large"],
    ["100,000 small integers", Array.from({ length: 100_000 }, (_, i) => i), "ok"],
    ["a cycle", cyclic, "ok"],
    ["deep nesting", deep, "ok"],
    ["plain data", { at: new Date(0), n: null, u: undefined, s: new Set([1n]) }, "ok"],
  ])("%s", (_name, value, verdict) => {
    expect(checkWorkflowValue(value)).toBe(verdict)
  })

  // admits: algorithmic: a value structured clone strips is stored empty, and a replay reads it back changed.
  it.each([
    ["an Error", new Error("m")],
    ["a Redacted", Redacted.make("s")],
    ["an Option", Option.some(1)],
    ["a function", () => 1],
  ])("refuses %s inside a result", (_name, value) => {
    expect(checkWorkflowValue({ list: [value] })).toBe("unserializable")
  })
})

// admits: algorithmic: the length cap, or an anchor, dropped from the check
it("holds an event type to the platform's grammar", () => {
  const accepted = ["approval", "_a-B9", "a".repeat(100)]
  const refused = ["", "a.b", "a:b", "-a", "a b", "a\n", "a".repeat(101)]
  expect([...accepted, ...refused].filter(isWorkflowEventType)).toEqual(accepted)
})
