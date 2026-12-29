import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createHeraLogger } from "../src/core/logger/index.js"
import { currentTraceparent, forkInvocation, HeraTelemetry, type HeraTelemetryHook } from "../src/core/telemetry/index.js"
import { makeTelemetryHarness } from "./telemetry-helpers.js"

const TRACE = "a".repeat(32)
const SPAN = "b".repeat(16)
const logger = createHeraLogger({ service: "svc" })

function spyConsole() {
  const lines: string[] = []
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")))
  }
  return lines
}

/** Runs `effect` as a route-like invocation under a trusted parent with the given sampled flag. */
function underRoute<A>(h: ReturnType<typeof makeTelemetryHarness>, flag: "00" | "01", effect: Effect.Effect<A>): Promise<A> {
  return Effect.runPromise(
    HeraTelemetry.run(
      h.telemetry,
      { name: "route", source: "internal", traceparent: `00-${TRACE}-${SPAN}-${flag}`, waitUntil: h.waitUntil },
      Effect.withSpan(effect, "route")
    )
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("forkInvocation", () => {
  // admits: integration: the parent link and the sampled flag cross from one invocation's tracer to another's; no type sees either
  test("under a sampled parent it exports its span in the parent's trace", async () => {
    const h = makeTelemetryHarness()
    await underRoute(h, "01", forkInvocation(h.hook, "job", logger.info("job.done")))
    await h.settle()
    const route = h.spans().find((span) => span.name === "route")
    const job = h.spans().find((span) => span.name === "job")
    expect(route?.traceId).toBe(TRACE)
    expect(job).toMatchObject({ traceId: TRACE, parentSpanId: route?.spanId })
    expect(h.logs().map((log) => log.body)).toEqual(["job.done"])
  })

  // admits: integration: an info line of an unsampled fork must be captured and dropped, not fall back to the console sink
  test("under an unsampled parent it drops its info lines and writes nothing to the console", async () => {
    const lines = spyConsole()
    const h = makeTelemetryHarness()
    await underRoute(h, "00", forkInvocation(h.hook, "job", logger.info("job.done").pipe(Effect.andThen(Effect.logInfo("raw")))))
    await h.settle()
    expect(h.posts).toEqual([])
    expect(lines).toEqual([])
  })

  // admits: integration: promotion of the child alone, and the caller answering normally past a defect in detached work
  test.each([
    ["defect", Effect.die(new Error("boom"))],
    ["interruption", Effect.interrupt],
  ] as const)("a %s promotes the fork and never reaches the caller", async (_label, end) => {
    const h = makeTelemetryHarness()
    const answer = await underRoute(
      h,
      "00",
      forkInvocation(h.hook, "job", logger.info("job.started").pipe(Effect.andThen(end))).pipe(Effect.as("answered"))
    )
    await h.settle()
    expect(answer).toBe("answered")
    expect(h.spans().map((span) => [span.name, span.traceId])).toEqual([["job", TRACE]])
    expect(h.logs().map((log) => log.body)).toEqual(["job.started"])
  })

  // admits: integration: a Worker refuses waitUntil after the response, so the call count, its timing and what the promise covers are the contract
  test("calls waitUntil once, before the caller answers, with a promise that covers the export", async () => {
    const h = makeTelemetryHarness()
    const held: Array<Promise<unknown>> = []
    const hook: HeraTelemetryHook = { telemetry: h.telemetry, waitUntil: (promise) => void held.push(promise) }
    const gate = Deferred.makeUnsafe<void>()
    await underRoute(h, "01", forkInvocation(hook, "job", Deferred.await(gate)))
    expect(held).toHaveLength(1)
    await h.settle()
    expect(h.spans().map((span) => span.name)).toEqual(["route"])
    Effect.runSync(Deferred.succeed(gate, undefined))
    await held[0]
    expect(h.spans().map((span) => span.name)).toEqual(["route", "job"])
    expect(held).toHaveLength(1)
  })

  // admits: integration: the caller's capture has ended when the fork logs, so an inherited one would swallow the line
  test("under unconfigured telemetry it logs to the console, not into the caller's ended invocation", async () => {
    const lines = spyConsole()
    const h = makeTelemetryHarness()
    const off = HeraTelemetry.make({ service: "svc", environment: "test", sink: {} })
    const work = Effect.sleep(5).pipe(Effect.andThen(logger.info("job.done")))
    await underRoute(h, "01", forkInvocation({ telemetry: off, waitUntil: h.waitUntil }, "job", work))
    await h.settle()
    expect(lines.some((line) => line.includes("job.done"))).toBe(true)
  })
})

describe("currentTraceparent", () => {
  // admits: algorithmic: effect's default tracer marks every span sampled, so the flag must come from the capture, not the span
  test("is undefined outside a span, and 00 for a span nothing exports", async () => {
    expect(await Effect.runPromise(currentTraceparent)).toBeUndefined()
    expect(await Effect.runPromise(Effect.withSpan(currentTraceparent, "loose"))).toMatch(/-00$/)
    expect(await underRoute(makeTelemetryHarness(), "01", currentTraceparent)).toMatch(new RegExp(`^00-${TRACE}-[0-9a-f]{16}-01$`))
  })
})
