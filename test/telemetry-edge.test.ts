import { describe, expect, test } from "vitest"
import { DEFAULT_HEAD_RATE, parseTraceparent, resolveEdgeTraceContext, traceparentOf } from "../src/core/telemetry/index.js"

const TRACE = "a".repeat(32)
const SPAN = "b".repeat(16)
const SAMPLED_IN = `00-${TRACE}-${SPAN}-01`
const never = () => 0.5
const always = () => 0

describe("resolveEdgeTraceContext", () => {
  // admits: algorithmic: an outside caller choosing the trace id or forcing sampled=1; a header's origin is runtime data
  test("external: the caller's context is ignored and only the draw samples", () => {
    const cold = resolveEdgeTraceContext({ source: "external", traceparent: SAMPLED_IN, random: never })
    expect(cold.traceId).not.toBe(TRACE)
    expect(cold.sampled).toBe(false)
    expect(cold.parent).toBeUndefined()
    expect(resolveEdgeTraceContext({ source: "external", traceparent: SAMPLED_IN, random: always }).sampled).toBe(true)
  })

  // admits: algorithmic: the edge owns the sampling bit even for a trusted caller, unlike resolveTraceContext
  test("internal: the trace id is kept and the flag is ignored both ways", () => {
    const cold = resolveEdgeTraceContext({ source: "internal", traceparent: SAMPLED_IN, random: never })
    expect(cold).toMatchObject({ traceId: TRACE, sampled: false })
    expect(cold.parent).toEqual({ traceId: TRACE, spanId: SPAN })
    expect(cold.spanId).not.toBe(SPAN)
    const hot = resolveEdgeTraceContext({ source: "internal", traceparent: `00-${TRACE}-${SPAN}-00`, random: always })
    expect(hot).toMatchObject({ traceId: TRACE, sampled: true })
  })

  // admits: algorithmic: a malformed trusted header must not poison the trace; a string's shape is runtime data
  test.each([
    ["absent", null],
    ["malformed", "nonsense"],
    ["an all-zero trace id", `00-${"0".repeat(32)}-${SPAN}-01`],
    ["an all-zero span id", `00-${TRACE}-${"0".repeat(16)}-01`],
    ["version ff", `ff-${TRACE}-${SPAN}-01`],
  ])("internal with %s is a fresh root", (_label, traceparent) => {
    const context = resolveEdgeTraceContext({ source: "internal", traceparent, random: never })
    expect(context.parent).toBeUndefined()
    expect(context.traceId).not.toBe(TRACE)
    expect(parseTraceparent(traceparentOf(context))).toMatchObject({ traceId: context.traceId, spanId: context.spanId, sampled: false })
  })

  // admits: algorithmic: the comparison against the rate, at and below its boundary
  test("headRate defaults to DEFAULT_HEAD_RATE and is an exclusive bound", () => {
    const at = (random: number, headRate?: number) =>
      resolveEdgeTraceContext({ source: "external", traceparent: undefined, headRate, random: () => random }).sampled
    expect([at(DEFAULT_HEAD_RATE), at(DEFAULT_HEAD_RATE / 2), at(0.5, 1), at(0, 0)]).toEqual([false, true, true, false])
  })
})
