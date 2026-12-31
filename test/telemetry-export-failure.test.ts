import { Redacted } from "effect"
import * as Effect from "effect/Effect"
import { describe, expect, test } from "vitest"
import { HeraTelemetry, type HeraTelemetryExportReport } from "../src/core/telemetry/index.js"
import { makeTelemetryHarness } from "./telemetry-helpers.js"

/** A value whose read throws, which no scrubber can turn into text. */
const unreadable = (): unknown =>
  Object.defineProperty([0], 0, {
    enumerable: true,
    get() {
      throw new Error("secret-bearing text")
    },
  })

/** One 5xx invocation with a span and a warn; answers how its `waitUntil` promise settled. */
async function invoke(h: ReturnType<typeof makeTelemetryHarness>, attributes: Record<string, unknown> = {}) {
  const held: Array<Promise<unknown>> = []
  const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: (promise) => void held.push(promise) })
  await Effect.runPromise(inv.provide(Effect.logWarning("w").pipe(Effect.withSpan("s", { attributes }))))
  inv.end({ status: 500 })
  return Promise.allSettled(held)
}

describe("an export that fails", () => {
  // admits: boundary-io: the value throws at the encoder, after the scrubber; one signal must not take the other with it
  test("reports a payload that cannot be serialized once, and still posts the other signal", async () => {
    const h = makeTelemetryHarness()
    const settled = await invoke(h, { bad: unreadable() })
    expect(settled.map((s) => s.status)).toEqual(["fulfilled"])
    expect(h.reports).toHaveLength(2)
    expect(h.reports.find((r) => r.signal === "traces")).toEqual({
      signal: "traces",
      outcome: "unserializable",
      records: 1,
      dropped: 0,
      promoted: true,
    })
    expect(h.reports.find((r) => r.signal === "logs")?.outcome).toBe("sent")
    expect(h.posts.map((p) => p.signal)).toEqual(["logs"])
    expect(JSON.stringify(h.reports)).not.toContain("secret-bearing")
  })

  // admits: integration: a consumer callback under waitUntil; its failure must not settle that promise while the other signal is still posting, which workerd would cut short
  test.each([
    [
      "throws",
      () => {
        throw new Error("reporter down")
      },
    ],
    ["rejects", () => Promise.reject(new Error("reporter down"))],
  ] as const)("a reporter that %s is called once per signal, and both posts finish first", async (_label, fail) => {
    const calls: Array<HeraTelemetryExportReport["signal"]> = []
    let logsReported = (): void => undefined
    const reported = new Promise<void>((resolve) => {
      logsReported = resolve
    })
    let tracesPosted = false
    const h = makeTelemetryHarness({
      fetch: (async (input: string | URL | Request) => {
        if (String(input).endsWith("/v1/traces")) {
          await reported
          // One turn of the event loop: every promise the reporter's failure settles has settled by then.
          await new Promise((resolve) => setImmediate(resolve))
          tracesPosted = true
        }
        return new Response("{}")
      }) as typeof globalThis.fetch,
      onExport: (report) => {
        calls.push(report.signal)
        if (report.signal === "logs") logsReported()
        return fail() as unknown as void
      },
    })
    const settled = await invoke(h)
    expect(settled.map((s) => s.status)).toEqual(["fulfilled"])
    expect(tracesPosted).toBe(true)
    expect(calls).toEqual(["logs", "traces"])
  })

  // admits: integration: the sink's base is an env string; the write token must not leave on a cleartext one, and the refusal must reach the reporter
  test.each([
    ["http://example.com", "rejected", []],
    ["http://localhost:4318", "sent", ["http://localhost:4318/v1/logs"]],
    ["http://127.0.0.1:4318", "sent", ["http://127.0.0.1:4318/v1/logs"]],
    ["http://[::1]:4318", "sent", ["http://[::1]:4318/v1/logs"]],
  ] as const)("a sink at %s is reported as %s", async (baseUrl, outcome, urls) => {
    const seen: string[] = []
    const reports: HeraTelemetryExportReport[] = []
    const pending: Array<Promise<unknown>> = []
    const telemetry = HeraTelemetry.make({
      service: "svc",
      environment: "test",
      sink: { baseUrl, token: Redacted.make("write-token") },
      fetch: (async (input: string | URL | Request) => {
        seen.push(String(input))
        return new Response("{}")
      }) as typeof globalThis.fetch,
      onExport: (report) => void reports.push(report),
    })
    const options = { name: "x", source: "external", waitUntil: (p: Promise<unknown>) => void pending.push(p) } as const
    await Effect.runPromise(HeraTelemetry.run(telemetry, options, Effect.logError("boom")))
    await Promise.all(pending)
    expect(seen).toEqual(urls)
    expect(reports.map((report) => [report.signal, report.outcome])).toEqual([["logs", outcome]])
  })

  // admits: boundary-io: a getter in a logged value runs in the caller's fiber, where a throw is a defect
  test("a log message that cannot be read exports without its text and never fails the caller", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(Effect.logWarning({ a: unreadable() })))
    inv.end()
    await h.settle()
    expect(h.logs().map((log) => [log.body, log.attributes])).toEqual([["", { log_error: "unserializable_message" }]])
  })
})
