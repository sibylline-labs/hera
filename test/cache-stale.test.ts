import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { describe, expect, it } from "vitest"
import { HeraCache, type HeraCacheOptions, type HeraCacheStaleServe } from "../src/index"
import { HeraTest } from "../src/testing/index"

const run = <A, E>(effect: Effect.Effect<A, E>) => HeraTest.runTest(effect, HeraTest.layer())

type Answer = Effect.Effect<string, string>
type Limits = Partial<Omit<HeraCacheOptions<string, string, string>, "lookup" | "onStaleServe">>

/** A cache with a 1 s TTL whose next answer the test sets, with each lookup, stale serve and scheduled task. */
function setup(limits: Limits) {
  const upstream: { answer: Answer } = { answer: Effect.succeed("v1") }
  const seen = { lookups: 0, stale: [] as Array<HeraCacheStaleServe<string, string>> }
  const tasks: Array<Effect.Effect<void>> = []
  const cache = HeraCache.make({
    ttlMs: 1_000,
    ...limits,
    onStaleServe: (info: HeraCacheStaleServe<string, string>) => Effect.sync(() => void seen.stale.push(info)),
    lookup: (_key: string): Answer =>
      Effect.suspend(() => {
        seen.lookups += 1
        return upstream.answer
      }),
  })
  return { cache, upstream, seen, tasks, scheduleRefresh: (task: Effect.Effect<void>) => void tasks.push(task) }
}

const mixedCause = () => Cause.combine(Cause.fail("503"), Cause.die("bug"))

describe("staleMs", () => {
  // admits: algorithmic: a stale hit that waits for its refresh, schedules one per call, or never takes the refreshed value
  it("answers the old success at once, schedules one refresh, and holds its result", async () => {
    const { cache, upstream, seen, tasks, scheduleRefresh } = setup({ staleMs: 5_000 })
    await run(
      Effect.gen(function* () {
        yield* cache.get("k", { scheduleRefresh })
        yield* HeraTest.advanceClock(999)
        expect(yield* cache.get("k", { scheduleRefresh })).toBe("v1")
        expect(tasks).toHaveLength(0)

        yield* HeraTest.advanceClock(1)
        upstream.answer = Effect.succeed("v2")
        expect([yield* cache.get("k", { scheduleRefresh }), yield* cache.get("k", { scheduleRefresh })]).toEqual(["v1", "v1"])
        expect(tasks).toHaveLength(1)
        expect(seen).toEqual({
          lookups: 1,
          stale: [1, 2].map(() => ({ key: "k", ageMs: 1_000, reason: "swr" })),
        })

        yield* tasks[0]!
        yield* HeraTest.advanceClock(999)
        expect(yield* cache.get("k", { scheduleRefresh })).toBe("v2")
        expect(seen.lookups).toBe(2)
      })
    )
  })

  // admits: algorithmic: a refresh that read the wall clock would stamp its answer decades ahead of the caller's clock and never expire
  it("gives the scheduled task its caller's clock", async () => {
    const { cache, upstream, tasks, scheduleRefresh } = setup({ staleMs: 5_000 })
    let at = 0
    await run(
      Effect.gen(function* () {
        yield* cache.get("k")
        yield* HeraTest.advanceClock(2_000)
        upstream.answer = Effect.map(Clock.currentTimeMillis, (now) => ((at = now), "v2"))
        yield* cache.get("k", { scheduleRefresh })
        yield* Effect.promise(() => Effect.runPromise(tasks[0]!))
        expect(at).toBe(yield* Clock.currentTimeMillis)
      })
    )
  })

  // admits: algorithmic: a failed refresh that evicts the success, or is repeated on every call while the upstream is down
  it("keeps the success when a refresh fails, and holds off the next one for negativeTtlMs", async () => {
    const { cache, upstream, seen, tasks, scheduleRefresh } = setup({ staleMs: 60_000, negativeTtlMs: 3_000 })
    await run(
      Effect.gen(function* () {
        yield* cache.get("k")
        yield* HeraTest.advanceClock(1_000)
        upstream.answer = Effect.fail("503")
        yield* cache.get("k", { scheduleRefresh })
        expect(Exit.isSuccess(yield* Effect.exit(tasks[0]!))).toBe(true)

        yield* HeraTest.advanceClock(2_999)
        expect(yield* cache.get("k", { scheduleRefresh })).toBe("v1")
        expect(tasks).toHaveLength(1)
        expect(seen.stale.at(-1)).toEqual({ key: "k", ageMs: 3_999, reason: "swr", error: "503" })
        yield* HeraTest.advanceClock(1)
        yield* cache.get("k", { scheduleRefresh })
        expect(tasks).toHaveLength(2)
      })
    )
  })

  // admits: algorithmic: a refresh whose request died blocking every later one, or a defect swallowed by the task
  it("schedules again 30 seconds after a refresh that never settled, and fails the task on a defect", async () => {
    const { cache, upstream, tasks, scheduleRefresh } = setup({ staleMs: 60_000 })
    await run(
      Effect.gen(function* () {
        yield* cache.get("k")
        yield* HeraTest.advanceClock(1_000)
        yield* cache.get("k", { scheduleRefresh })
        yield* HeraTest.advanceClock(29_999)
        yield* cache.get("k", { scheduleRefresh })
        expect(tasks).toHaveLength(1)
        yield* HeraTest.advanceClock(1)
        yield* cache.get("k", { scheduleRefresh })
        expect(tasks).toHaveLength(2)

        upstream.answer = Effect.die(new Error("bug"))
        expect(Exit.hasDies(yield* Effect.exit(tasks[1]!))).toBe(true)
        expect(yield* cache.get("k", { scheduleRefresh })).toBe("v1")
      })
    )
  })

  // admits: algorithmic: a call with no scheduler served stale with no refresh ever running, or a window that never closes
  it.each([
    ["with no scheduler", 1_000, false],
    ["past staleMs", 5_001, true],
  ])("looks up in the foreground %s", async (_label, ageMs, scheduled) => {
    const { cache, upstream, seen, tasks, scheduleRefresh } = setup({ staleMs: 5_000 })
    await run(
      Effect.gen(function* () {
        yield* cache.get("k")
        yield* HeraTest.advanceClock(ageMs)
        upstream.answer = Effect.succeed("v2")
        expect(yield* cache.get("k", scheduled ? { scheduleRefresh } : undefined)).toBe("v2")
      })
    )
    expect([seen.lookups, seen.stale, tasks]).toEqual([2, [], []])
  })
})

describe("staleIfErrorMs", () => {
  // admits: algorithmic: an outage reaching the caller inside the window, one lookup per call during it, or a shield with no end
  it("answers the old success for a typed failure until the window closes", async () => {
    const { cache, upstream, seen } = setup({ staleIfErrorMs: 10_000, negativeTtlMs: 4_000 })
    await run(
      Effect.gen(function* () {
        yield* cache.get("k")
        upstream.answer = Effect.fail("503")
        yield* HeraTest.advanceClock(6_000)
        expect([yield* cache.get("k"), yield* cache.get("k")]).toEqual(["v1", "v1"])
        // The held failure answers the second call: one lookup, two stale serves.
        expect(seen).toEqual({
          lookups: 2,
          stale: [1, 2].map(() => ({ key: "k", ageMs: 6_000, reason: "error", error: "503" })),
        })

        yield* HeraTest.advanceClock(4_000)
        expect(yield* cache.get("k")).toBe("v1")
        yield* HeraTest.advanceClock(1)
        expect(yield* Effect.flip(cache.get("k"))).toBe("503")
      })
    )
  })

  // admits: algorithmic: a bug or a cancelled request hidden behind a stale answer; only the cause tells them from a typed failure
  it.each([
    ["a defect", Effect.die("bug"), Exit.hasDies],
    ["an interruption", Effect.interrupt, Exit.hasInterrupts],
    ["a typed failure beside a defect", Effect.failCause(mixedCause()), Exit.hasDies],
  ] as const)("never shields %s", async (_label, answer, isKind) => {
    const { cache, upstream, seen } = setup({ staleIfErrorMs: 10_000 })
    await run(
      Effect.gen(function* () {
        yield* cache.get("k")
        yield* HeraTest.advanceClock(1_000)
        upstream.answer = answer
        const exit = yield* Effect.exit(cache.get("k"))
        expect(isKind(exit)).toBe(true)
        // The success is still there for the next typed failure.
        upstream.answer = Effect.fail("503")
        expect(yield* cache.get("k")).toBe("v1")
      })
    )
    expect(seen.stale).toHaveLength(1)
  })

  // admits: algorithmic: a value invalidated while its lookup ran, then served by that lookup's failure
  it("does not answer a success invalidated during the failing lookup", async () => {
    const { cache, upstream } = setup({ staleIfErrorMs: 10_000 })
    const exit = await run(
      Effect.gen(function* () {
        yield* cache.get("k")
        yield* HeraTest.advanceClock(1_000)
        upstream.answer = Effect.andThen(Effect.sleep(10), Effect.fail("503"))
        const waiter = yield* Effect.forkChild(Effect.flip(cache.get("k")))
        yield* Effect.yieldNow
        yield* cache.invalidate("k")
        yield* HeraTest.advanceClock(10)
        return yield* Fiber.join(waiter)
      })
    )
    expect(exit).toBe("503")
  })
})

// admits: algorithmic: a window that closes before the TTL does; the bound compares two numbers, which no type sees
it.each([
  ["staleMs below ttlMs", { staleMs: 999 }],
  ["staleIfErrorMs below ttlMs", { staleIfErrorMs: 999 }],
  ["staleMs NaN", { staleMs: Number.NaN }],
  ["staleIfErrorMs Infinity", { staleIfErrorMs: Number.POSITIVE_INFINITY }],
])("refuses %s with a RangeError", (_label, limits) => {
  expect(() => setup(limits)).toThrow(RangeError)
})
