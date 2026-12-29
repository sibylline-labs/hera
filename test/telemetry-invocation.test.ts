import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { afterEach, describe, expect, test, vi } from "vitest"
import { HeraConfigError } from "../src/core/config/types.js"
import { HeraError } from "../src/core/errors/index.js"
import { exportableErrorFields } from "../src/core/telemetry/error-fields.js"
import { HeraTelemetry, resolveTelemetryConfig } from "../src/core/telemetry/index.js"
import { makeTelemetryHarness } from "./telemetry-helpers.js"

const EXTERNAL_TP = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`

const work = Effect.logInfo("step").pipe(Effect.withSpan("child"), Effect.withSpan("root"))

afterEach(() => {
  vi.restoreAllMocks()
})

describe("HeraTelemetry config", () => {
  // admits: boundary-io: env-parsed sink.baseUrl strings that are unset, blank, or slash-only ("/", "///", "  ///  ") must fail closed with HeraConfigError (status: "invalid", envKey: "LOGFIRE_BASE_URL") while valid URLs strip surrounding whitespace and trailing slashes; runtime string values from environment bindings cannot be checked by tsc or ast-grep
  test.each([
    ["omitted baseUrl", undefined],
    ["empty baseUrl", ""],
    ["whitespace baseUrl", "   "],
    ["single-slash baseUrl", "/"],
    ["slash-only baseUrl", "///"],
    ["padded slash-only baseUrl", "  ///  "],
  ] as const)("a token with %s is refused with HeraConfigError", (_label, baseUrl) => {
    const sink = baseUrl === undefined ? { token: Redacted.make("t") } : { baseUrl, token: Redacted.make("t") }
    let caught: unknown
    try {
      resolveTelemetryConfig({ service: "svc", environment: "test", sink })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HeraConfigError)
    expect(caught).toMatchObject({ status: "invalid", envKey: "LOGFIRE_BASE_URL" })
    expect(() => HeraTelemetry.make({ service: "svc", environment: "test", sink })).toThrow(HeraConfigError)

    const resolved = resolveTelemetryConfig({
      service: "svc",
      environment: "test",
      sink: { baseUrl: "  https://logfire.test///  ", token: Redacted.make("t") },
    })
    expect(resolved.target?.baseUrl).toBe("https://logfire.test")
  })

  // admits: a silent tokenless boot or a warn per request; runtime behaviour
  test("no token warns hera.telemetry.unconfigured once and never posts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const h = makeTelemetryHarness({ sink: {} })
    expect(h.telemetry.configured).toBe(false)
    for (let i = 0; i < 3; i++) {
      const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
      await Effect.runPromise(inv.provide(Effect.logError("boom")))
      inv.end({ status: 500 })
    }
    await h.settle()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(warn.mock.calls[0]?.[0])).event).toBe("hera.telemetry.unconfigured")
    expect(h.posts).toEqual([])
  })

  // admits: I/O at construction; runtime behaviour
  test("make and begin do no I/O", () => {
    const h = makeTelemetryHarness()
    h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    expect(h.posts).toEqual([])
  })
})

describe("tail promotion", () => {
  // admits: billing for healthy traffic; the promotion decision is runtime
  test("(a) a healthy, fast, unsampled invocation posts nothing", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(work))
    inv.end({ status: 200 })
    await h.settle()
    expect(h.posts).toEqual([])
  })

  // admits: a routine warn promoting the buffer; runtime decision
  test("(b) a warn posts its own record and promotes nothing", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(work.pipe(Effect.andThen(Effect.logWarning("routine")))))
    inv.end({ status: 200 })
    await h.settle()
    expect(h.posts.map((p) => p.signal)).toEqual(["logs"])
    expect(h.logs().map((r) => r.severityText)).toEqual(["WARN"])
    expect(h.posts[0]?.headers.get("authorization")).toBe("hera-test-write-token")
  })

  // admits: a failing invocation exporting nothing; runtime decision
  test.each([
    ["an error log", Effect.logError("bad"), {}],
    ["a 5xx", Effect.void, { status: 503 }],
    ["a defect", Effect.void, { defect: true }],
  ] as const)("(c) %s promotes spans and info records", async (_label, extra, outcome) => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(work.pipe(Effect.andThen(extra))))
    inv.end(outcome)
    await h.settle()
    expect(h.spans().map((s) => s.name)).toEqual(["child", "root"])
    const logs = h.logs()
    expect(logs.some((r) => r.severityText === "INFO")).toBe(true)
  })

  // admits: a slow invocation missed; clock-driven
  test("(c) a slow invocation promotes", async () => {
    let now = 0
    const h = makeTelemetryHarness({ now: () => now })
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(work))
    now = 1_001
    inv.end({ status: 200 })
    await h.settle()
    expect(h.posts.map((p) => p.signal).sort()).toEqual(["logs", "traces"])
  })

  // admits: an error span without fingerprint or with raw line 1; runtime text
  test("(c) a dying span carries the exception event and fingerprint, line 1 redacted", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    const dies = Effect.sync(() => {
      throw new TypeError("leaky detail")
    }).pipe(Effect.withSpan("dies"))
    await Effect.runPromiseExit(inv.provide(dies))
    inv.end({ defect: true })
    await h.settle()
    const span = h.spans()[0]!
    expect(span.statusCode).toBe(2)
    expect(JSON.stringify(h.posts)).toContain('"message":"TypeError"')
    expect(span.attributes["logfire.exception.fingerprint"]).toMatch(/^[0-9a-f]{16}$/)
    const event = span.events.find((e) => e.name === "exception")!
    expect(event.attributes["exception.message"]).toBe("[REDACTED]")
    expect(String(event.attributes["exception.stacktrace"]).split("\n")[0]).toBe("TypeError: [REDACTED]")
    expect(JSON.stringify(h.posts)).not.toContain("leaky detail")
  })

  // admits: caller refusals opening Logfire issues; runtime classification
  test("a catalogued 4xx records error.code and does not promote", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    const refused = Effect.fail(
      new HeraError({ code: "not_found", httpStatus: 404, publicMessage: "Not found", requestId: "req_x" as never })
    ).pipe(Effect.withSpan("refuses"))
    await Effect.runPromiseExit(inv.provide(refused))
    inv.end({ status: 404 })
    await h.settle()
    expect(h.posts).toEqual([])
  })

  // admits: unbounded buffering (Gate-0 48/32); runtime count
  test("the span ring keeps the newest 48 and reports the rest dropped", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(Effect.forEach(Array.from({ length: 60 }, (_, i) => i), (i) => Effect.withSpan(Effect.void, `s${i}`))))
    inv.end({ status: 500 })
    await h.settle()
    const spans = h.spans()
    expect(spans).toHaveLength(48)
    expect(spans[0]?.name).toBe("s12")
    expect(h.reports.find((r) => r.signal === "traces")?.dropped).toBe(12)
  })

  // admits: a guard and a boundary both ending double-export; runtime state
  test("end is idempotent", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(Effect.logWarning("w")))
    inv.end()
    inv.end({ status: 500 })
    await h.settle()
    expect(h.posts).toHaveLength(1)
  })
})

describe("trace context", () => {
  // admits: an external caller choosing trace id or forcing sampled=1 (D4); runtime header
  test("(d) source external ignores a caller traceparent with sampled=1", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", traceparent: EXTERNAL_TP, waitUntil: h.waitUntil })
    expect(inv.sampled).toBe(false)
    await Effect.runPromise(inv.provide(work))
    inv.end({ status: 500 })
    await h.settle()
    const spans = h.spans()
    expect(spans.map((s) => s.traceId)).not.toContain("a".repeat(32))
    expect(spans.find((s) => s.name === "root")?.parentSpanId).toBeUndefined()
  })

  // admits: a trusted parent ignored; runtime header
  test("source internal parents under the traceparent and follows its sampled flag", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "internal", traceparent: EXTERNAL_TP, waitUntil: h.waitUntil })
    expect(inv.sampled).toBe(true)
    await Effect.runPromise(inv.provide(work))
    inv.end({ status: 200 })
    await h.settle()
    const root = h.spans().find((s) => s.name === "root")
    expect(root?.traceId).toBe("a".repeat(32))
    expect(root?.parentSpanId).toBe("b".repeat(16))
  })

  // admits: head sampling never exporting; runtime decision
  test("a root head-sampled below headRate exports without promotion", async () => {
    const h = makeTelemetryHarness({ random: () => 0.001 })
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(work))
    inv.end({ status: 200 })
    await h.settle()
    expect(h.posts.map((p) => p.signal).sort()).toEqual(["logs", "traces"])
  })
})

describe("export transport", () => {
  // admits: a 530 counted as sent; runtime status
  test("any non-2xx (workerd's 530) is rejected, never sent", async () => {
    const h = makeTelemetryHarness({ status: 530 })
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(Effect.logWarning("w")))
    inv.end()
    await h.settle()
    expect(h.reports.map((r) => r.outcome)).toEqual(["rejected"])
  })

  // admits: missing deployment.environment.name (PRD contract); runtime payload
  test("resource carries service, environment, version and the sdk name", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    await Effect.runPromise(inv.provide(Effect.logWarning("w")))
    inv.end()
    await h.settle()
    const resource = h.logs()[0]!.resource
    expect(resource["service.name"]).toBe("svc")
    expect(resource["deployment.environment.name"]).toBe("test")
    expect(resource["service.version"]).toBe("v1")
    expect(resource["telemetry.sdk.name"]).toBe("@sibylline-labs/hera")
  })
  // admits: a failed span that cannot tell a rate limit from a timeout; an upstream's prose in a span attribute
  test("a catalogued 5xx exports code-shaped fields as error.field.*, never free text", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    const failed = Effect.fail(
      HeraError.badGateway("Linear did not complete the request", {
        code: "linear_unavailable",
        fields: { reason: "linear_rate_limited", linearStatus: 429, detail: "upstream said slow down", "bad key": "x" },
      })
    ).pipe(Effect.withSpan("fails"))
    await Effect.runPromiseExit(inv.provide(failed))
    inv.end({ status: 502 })
    await h.settle()
    const span = h.spans()[0]!
    expect(span.attributes["error.code"]).toBe("linear_unavailable")
    expect(span.attributes["error.field.reason"]).toBe("linear_rate_limited")
    expect(span.attributes["error.field.linearStatus"]).toBe(429)
    expect(JSON.stringify(h.posts)).not.toContain("slow down")
    expect(JSON.stringify(h.posts)).not.toContain("bad key")
  })
  // admits: a bearer token, JWT, hex digest or opaque id riding a catalogued error's fields into Logfire
  test("a token-shaped or opaque field value is dropped, a code is kept", async () => {
    const h = makeTelemetryHarness()
    const inv = h.telemetry.begin({ name: "x", source: "external", waitUntil: h.waitUntil })
    const secrets = {
      bearer: ["Bearer", "abcDEF0123456789"].join(" "),
      jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjMifQ", "c2lnbmF0dXJl"].join("."),
      hex: "0123456789abcdef".repeat(4),
      opaque: "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4",
      prefixed: ["tok", "live", "9f8e7d6c5b4a39281716"].join("_"),
      uuid: "123e4567-e89b-12d3-a456-426614174000",
    }
    const failed = Effect.fail(
      HeraError.badGateway("x", { code: "linear_unavailable", fields: { ...secrets, reason: "linear_rate_limited" } })
    ).pipe(Effect.withSpan("fails"))
    await Effect.runPromiseExit(inv.provide(failed))
    inv.end({ status: 502 })
    await h.settle()
    const span = h.spans()[0]!
    expect(span.attributes["error.field.reason"]).toBe("linear_rate_limited")
    for (const key of Object.keys(secrets)) expect(span.attributes[`error.field.${key}`]).toBeUndefined()
    const wire = JSON.stringify(h.posts)
    for (const value of Object.values(secrets)) expect(wire).not.toContain(value)
  })
  // admits: a value a consumer's own secretShapes would redact in logs riding a field into a span
  test("a field value matching the consumer's secret shapes is dropped", () => {
    const error = { fields: { reason: "linear_rate_limited", plan: "acmeprivateplan" } }
    expect(exportableErrorFields(error, { secretShapes: [/acmeprivate/] })).toEqual({ reason: "linear_rate_limited" })
  })
})
