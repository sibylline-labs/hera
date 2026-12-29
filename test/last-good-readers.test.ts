import { Redacted } from "effect"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Schema from "effect/Schema"
import * as Tracer from "effect/Tracer"
import { describe, expect, it } from "vitest"
import { HeraConfig, HeraFlags, type LogEntry } from "../src/index"
import { HeraTest } from "../src/testing/index"
import { ORG_A, ORG_B } from "./fixtures/ofrep"

const TOKEN = "pylf_v1_us_TESTTOKENSECRET"
const BASE = "https://lf.test"
const TTL = 60_000
const WINDOW = 600_000

type Fetch = (init: RequestInit | undefined) => Response | Promise<Response>

const variable = (value: unknown): Fetch => () =>
  new Response(JSON.stringify({ latest_version: { serialized_value: JSON.stringify(value) } }), { status: 200 })
const flagsOn: Fetch = () =>
  new Response(JSON.stringify({ flags: [{ key: "beta", value: true, variant: "on" }] }), { status: 200 })
const refuses = (status: number): Fetch => () => new Response(`refused ${TOKEN}`, { status })
const drops: Fetch = () => Promise.reject(new TypeError(`network down ${TOKEN}`))
/** Like workerd's `fetch`, rejects only when the request is aborted. */
const hangs: Fetch = (init) =>
  new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))

/** An upstream whose next answer the test sets. */
function upstream(answer: Fetch) {
  const up = { answer, calls: 0 }
  const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    up.calls += 1
    return up.answer(init)
  }) as typeof globalThis.fetch
  return { up, fetch }
}

const token = Redacted.make(TOKEN)
const GROUP = HeraConfig.dials({
  name: "dials_test",
  defaults: { batch: 25, retry_ms: 100 },
  overrides: Schema.Struct({ batch: Schema.optional(Schema.Number) }),
})

type Options = { readonly fetch: typeof globalThis.fetch; readonly staleIfErrorMs?: number }
type Read = Effect.Effect<unknown>

/** Each reader's one read, its good upstream, and what it answers fresh and as a fallback. */
const READERS: ReadonlyArray<[string, (o: Options) => Read, Fetch, object, (reason: string) => object]> = [
  [
    "managedVariables",
    (o) => HeraConfig.managedVariables({ token, base: BASE, ttlMs: TTL, ...o }).get("limit", Schema.Number, 1),
    variable(5),
    { value: 5, source: "variable" },
    (reason) => ({ value: 1, source: "fallback", reason }),
  ],
  [
    "dials",
    (o) => GROUP.read(HeraConfig.dialReaders({ ttlMs: TTL, ...o }).reader({ token: TOKEN, base: BASE })),
    variable({ batch: 50 }),
    { values: { batch: 50, retry_ms: 100 }, source: "variable" },
    (reason) => ({ values: { batch: 25, retry_ms: 100 }, source: reason }),
  ],
  [
    "ofrep",
    (o) =>
      HeraFlags.ofrep({ token, base: BASE, ttlMs: TTL, ...o }).evaluate("beta", Schema.Boolean, { targetingKey: ORG_A }, false),
    flagsOn,
    { value: true, source: "flag", variant: "on" },
    (reason) => ({ value: false, source: "fallback", reason }),
  ],
]

/** Runs `effect` and returns its value, every log line and the name of every span that failed. */
async function run<A>(effect: Effect.Effect<A>) {
  const lines: LogEntry[] = []
  const failedSpans: string[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      const end = span.end.bind(span)
      span.end = (time, exit) => {
        end(time, exit)
        if (Exit.isFailure(exit)) failedSpans.push(options.name)
      }
      return span
    },
  })
  const value = await HeraTest.runTest(
    effect.pipe(Effect.withTracer(tracer)),
    HeraTest.layer({ sink: (_line, entry) => lines.push(entry) })
  )
  return { value, lines, failedSpans }
}

describe.each(READERS)("staleIfErrorMs on %s", (_name, build, good, fresh, fallback) => {
  // admits: integration: an outage inside the window dropping to the code fallback, a stale value not marked, a shield with no end, or the token in a reading or a line
  it.each<[string, Fetch, string]>([
    ["a 503", refuses(503), "rejected"],
    ["a transport failure", drops, "unreachable"],
  ])("answers the last good value through %s, and the fallback past the window", async (_label, outage, reason) => {
    const { up, fetch } = upstream(good)
    const read = build({ fetch, staleIfErrorMs: WINDOW })
    const { value, lines } = await run(
      Effect.gen(function* () {
        const first = yield* read
        up.answer = outage
        yield* HeraTest.advanceClock(TTL)
        const shielded = yield* read
        yield* HeraTest.advanceClock(WINDOW - TTL)
        const atTheEdge = yield* read
        yield* HeraTest.advanceClock(TTL)
        const past = yield* read
        up.answer = good
        yield* HeraTest.advanceClock(TTL)
        return [first, shielded, atTheEdge, past, yield* read]
      })
    )
    expect(value).toEqual([
      fresh,
      { ...fresh, stale: { ageMs: TTL, reason } },
      { ...fresh, stale: { ageMs: WINDOW, reason } },
      fallback(reason),
      fresh,
    ])
    expect(JSON.stringify([value, lines])).not.toContain(TOKEN)
  })

  // admits: integration: the option's typed failure leaking into the default path, where a failed span per read would export the trace of every request during an outage
  it("without the option, answers the fallback after the TTL and fails no span", async () => {
    const { up, fetch } = upstream(good)
    const read = build({ fetch })
    const { value, failedSpans } = await run(
      Effect.gen(function* () {
        yield* read
        up.answer = refuses(503)
        yield* HeraTest.advanceClock(TTL)
        return [yield* read, yield* read]
      })
    )
    expect(value).toEqual([fallback("rejected"), fallback("rejected")])
    expect(up.calls).toBe(2)
    expect(failedSpans).toEqual([])
  })

  // admits: boundary-io: an unreadable 200 treated as an outage, or the value it replaced coming back when the next fetch fails
  it("lets an unreadable answer replace the last good value", async () => {
    const { up, fetch } = upstream(good)
    const read = build({ fetch, staleIfErrorMs: WINDOW })
    const { value } = await run(
      Effect.gen(function* () {
        yield* read
        up.answer = () => new Response("<html>", { status: 200 })
        yield* HeraTest.advanceClock(TTL)
        const unreadable = yield* read
        up.answer = refuses(503)
        yield* HeraTest.advanceClock(TTL)
        return [unreadable, yield* read]
      })
    )
    expect(value).toEqual([fallback("unparseable"), fallback("unparseable")])
  })
})

// admits: boundary-io: a deleted variable served from its last value, as if the 404 were an outage
it("a managed variable's 404 answers absent, not the last good value", async () => {
  const { up, fetch } = upstream(variable(5))
  const vars = HeraConfig.managedVariables({ token, base: BASE, ttlMs: TTL, staleIfErrorMs: WINDOW, fetch })
  const { value } = await run(
    Effect.gen(function* () {
      yield* vars.get("limit", Schema.Number, 1)
      up.answer = refuses(404)
      yield* HeraTest.advanceClock(TTL)
      return yield* vars.get("limit", Schema.Number, 1)
    })
  )
  expect(value).toEqual({ value: 1, source: "fallback", reason: "absent" })
})

// admits: algorithmic: a stale mark shared between fibers, so a fresh read is reported stale or a stale one is not
it("marks only the stale one of two concurrent reads, and warns for neither", async () => {
  const { up, fetch } = upstream(flagsOn)
  const flags = HeraFlags.ofrep({ token, base: BASE, ttlMs: TTL, staleIfErrorMs: WINDOW, fetch })
  const read = (org: string) => flags.evaluate("beta", Schema.Boolean, { targetingKey: org }, false)
  const { value, lines } = await run(
    Effect.gen(function* () {
      yield* read(ORG_A)
      yield* HeraTest.advanceClock(TTL / 2)
      yield* read(ORG_B)
      yield* HeraTest.advanceClock(TTL / 2)
      up.answer = refuses(503)
      return yield* Effect.all([read(ORG_A), read(ORG_B)], { concurrency: "unbounded" })
    })
  )
  const on = { value: true, source: "flag", variant: "on" }
  expect(value).toEqual([{ ...on, stale: { ageMs: TTL, reason: "rejected" } }, on])
  expect(lines.filter((l) => l.level === "warn")).toEqual([])
})

// admits: algorithmic: a group that stops waiting before its reader's fetch fails, so a hung Logfire answers the defaults though a good value is held
it("a dial group answers its last good values when Logfire hangs, on the default timeouts", async () => {
  const { up, fetch } = upstream(variable({ batch: 50 }))
  const vars = HeraConfig.dialReaders({ ttlMs: TTL, staleIfErrorMs: WINDOW, fetch }).reader({ token: TOKEN, base: BASE })
  const { value } = await run(
    Effect.gen(function* () {
      yield* GROUP.read(vars)
      up.answer = hangs
      yield* HeraTest.advanceClock(TTL)
      const fiber = yield* Effect.forkChild(GROUP.read(vars))
      yield* Effect.yieldNow
      yield* HeraTest.advanceClock(1_000)
      return yield* Fiber.join(fiber)
    })
  )
  expect(value).toEqual({
    values: { batch: 50, retry_ms: 100 },
    source: "variable",
    stale: { ageMs: TTL + 1_000, reason: "unreachable" },
  })
})
