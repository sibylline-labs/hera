import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Hera, HeraDurableCache, type HeraTieredCacheOptions } from "../src/index"
import { HeraTest, makeTestDurableObjectState } from "../src/testing/durable-object/index"

const Grant = Schema.Struct({ plan: Schema.String, until: Schema.Date })
type Grant = typeof Grant.Type
const grant = (plan: string): Grant => ({ plan, until: new Date(1_800_000_000_000) })

class GrantsDO extends Hera.TenantDurableObject.configure({ service: "grants" }) {}

type Harness = ReturnType<typeof makeTestDurableObjectState>
const wake = (harness: Harness) => new GrantsDO(harness.state, {})
const run = <A, E>(effect: Effect.Effect<A, E>) => HeraTest.runTest(effect, HeraTest.layer())
const tables = (harness: Harness) => harness.sqliteDb.prepare("SELECT name FROM sqlite_master").all()
const keys = (harness: Harness) =>
  harness.sqliteDb.prepare("SELECT namespace, key FROM _hera_cache ORDER BY namespace, key").all().map((row) => {
    const { namespace, key } = row as { namespace: string; key: string }
    return `${namespace}/${key}`
  })

const plans = (tenant: GrantsDO, options: { namespace?: string; maxEntries?: number; ttlMs?: number } = {}) =>
  HeraDurableCache.make({ db: tenant.db, namespace: "plans", schema: Grant, ttlMs: 1_000, ...options })

describe("HeraDurableCache.make", () => {
  // admits: integration: a read that creates the table, or a value that does not outlive its instance; both are stored state
  it("writes nothing on a read, and keeps a written value for the next instance", async () => {
    const harness = makeTestDurableObjectState()
    const cache = plans(wake(harness))
    await run(
      Effect.gen(function* () {
        expect(yield* cache.get("a")).toEqual(Option.none())
        yield* cache.delete("a")
        yield* cache.clear()
        expect(tables(harness)).toEqual([])

        yield* cache.set("a", grant("pro"), (yield* Effect.clockWith((clock) => clock.currentTimeMillis)) - 400)
        const next = plans(wake(harness))
        const stored = Option.getOrThrow(yield* next.get("a"))
        expect(stored.value).toEqual(grant("pro"))
        // Held through `expires_at`, 1000 ms after it was stored.
        yield* HeraTest.advanceClock(600)
        expect(yield* next.get("a")).toEqual(Option.some(stored))
        yield* HeraTest.advanceClock(1)
        expect(yield* next.get("a")).toEqual(Option.none())
      })
    )
  })

  // admits: boundary-io: bytes written by an older schema or cut short reach the reader as a value or an error
  it.each([
    ["text that is not JSON", "{"],
    ["a row of another shape", JSON.stringify({ plan: 1 })],
  ])("reads %s as a miss, and the next set replaces it", async (_label, bytes) => {
    const harness = makeTestDurableObjectState()
    const cache = plans(wake(harness))
    await run(
      Effect.gen(function* () {
        yield* cache.set("a", grant("pro"))
        harness.sqliteDb.prepare("UPDATE _hera_cache SET value_json = ?").all(bytes)
        expect(yield* cache.get("a")).toEqual(Option.none())
        yield* cache.set("a", grant("free"))
        expect(Option.getOrThrow(yield* cache.get("a")).value.plan).toBe("free")
      })
    )
  })

  // admits: integration: a namespace that outgrows its cap, evicts what it just wrote, keeps expired rows or empties a neighbour
  it("drops expired rows, then the oldest, within its own namespace", async () => {
    const harness = makeTestDurableObjectState()
    const other = plans(wake(harness), { namespace: "other" })
    const first = plans(wake(harness), { maxEntries: 2 })
    await run(
      Effect.gen(function* () {
        yield* other.set("a", grant("pro"))
        for (const key of ["a", "b"]) {
          yield* first.set(key, grant("pro"))
          yield* HeraTest.advanceClock(10)
        }
        yield* first.set("a", grant("free"))
        // Another instance counts the rows it finds.
        const second = plans(wake(harness), { maxEntries: 2 })
        yield* second.set("c", grant("pro"))
        expect(keys(harness)).toEqual(["other/a", "plans/a", "plans/c"])

        yield* HeraTest.advanceClock(1_001)
        yield* second.set("d", grant("pro"))
        expect(keys(harness)).toEqual(["other/a", "plans/d"])
        yield* second.set("e", grant("pro"))
        yield* second.delete("d")
        yield* second.set("f", grant("pro"))
        expect(keys(harness)).toEqual(["other/a", "plans/e", "plans/f"])
        yield* second.clear()
        expect(keys(harness)).toEqual(["other/a"])
      })
    )
  })

  // admits: integration: a write that trusts a count another instance or fiber has changed since; the counts live in two closures and one table
  it("holds the cap when two instances write one namespace", async () => {
    const harness = makeTestDurableObjectState()
    const tenant = wake(harness)
    const [one, two] = [plans(tenant, { maxEntries: 2 }), plans(tenant, { maxEntries: 2 })]
    await run(
      Effect.gen(function* () {
        for (const [cache, key] of [[one, "a"], [two, "b"], [two, "c"], [one, "d"], [one, "e"], [two, "f"]] as const) {
          yield* cache.set(key, grant("pro"))
          yield* HeraTest.advanceClock(10)
        }
        expect(keys(harness)).toEqual(["plans/e", "plans/f"])
      })
    )
  })

  // admits: integration: two writes of one new key both count it, so a later write evicts a row that fits; needs a fiber that yields part way
  it("evicts nothing that fits wherever another fiber's write falls", async () => {
    for (let ops = 3; ops <= 24; ops += 1) {
      const harness = makeTestDurableObjectState()
      const cache = plans(wake(harness), { maxEntries: 3 })
      const together = Effect.all([cache.set("a", grant("pro")), cache.set("a", grant("free")), cache.set("b", grant("pro"))], {
        concurrency: "unbounded",
      }).pipe(Effect.updateContext((context: Context.Context<never>) => Context.add(context, References.MaxOpsBeforeYield, ops)))
      await run(Effect.andThen(together, cache.set("c", grant("pro"))))
      expect(keys(harness), `a yield every ${ops} ops`).toEqual(["plans/a", "plans/b", "plans/c"])
    }
  })

  // admits: boundary-io: SQLite stores an infinite REAL and turns NaN into NULL, so the row never expires or the write fails on a constraint
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("refuses a value stored at %s", async (storedAt) => {
    const harness = makeTestDurableObjectState()
    const cache = plans(wake(harness))
    const error = await run(Effect.flip(cache.set("a", grant("pro"), storedAt)))
    expect(error).toMatchObject({ _tag: "HeraSqlError", operation: "HeraDurableCache.set", reason: "storedAt must be a finite number" })
    expect(tables(harness)).toEqual([])
  })
})

/** A tiered cache on a fresh instance, over an upstream the test turns off. */
function tiered(harness: Harness, limits: Partial<HeraTieredCacheOptions<string, Grant, string>> = {}) {
  const upstream = { answer: Effect.succeed(grant("pro")) as Effect.Effect<Grant, string>, lookups: 0 }
  const ages: Array<readonly [string, number]> = []
  const tenant = wake(harness)
  const cache = HeraDurableCache.tiered({
    db: tenant.db,
    namespace: "plans",
    schema: Grant,
    ttlMs: 1_000,
    staleIfErrorMs: 86_400_000,
    onStaleServe: ({ reason, ageMs }) => Effect.sync(() => void ages.push([reason, ageMs])),
    lookup: (_key: string) =>
      Effect.suspend(() => {
        upstream.lookups += 1
        return upstream.answer
      }),
    ...limits,
  })
  return { cache, upstream, ages, tenant }
}

describe("HeraDurableCache.tiered", () => {
  // admits: integration: an eviction that costs a lookup, a stored value whose age restarts on read, or an outage that empties the object
  it("carries a value and its age over an eviction, and shields an outage from storage", async () => {
    const harness = makeTestDurableObjectState()
    await run(
      Effect.gen(function* () {
        yield* tiered(harness).cache.get("org")
        yield* HeraTest.advanceClock(600)
        const second = tiered(harness)
        expect(yield* second.cache.get("org")).toEqual(grant("pro"))
        expect(second.upstream.lookups).toBe(0)
        // 1000 ms after the first instance stored it, not after this one read it.
        yield* HeraTest.advanceClock(400)
        second.upstream.answer = Effect.succeed(grant("free"))
        expect(yield* second.cache.get("org")).toEqual(grant("free"))

        yield* HeraTest.advanceClock("24 hours")
        const third = tiered(harness)
        third.upstream.answer = Effect.fail("503")
        expect(yield* third.cache.get("org")).toEqual(grant("free"))
        expect(third.ages).toEqual([["error", 86_400_000]])
        yield* HeraTest.advanceClock(1)
        expect(yield* Effect.flip(third.cache.get("org"))).toBe("503")
      })
    )
  })

  // admits: integration: an invalidated value coming back from storage after the next eviction
  it("invalidates both tiers", async () => {
    const harness = makeTestDurableObjectState()
    await run(
      Effect.gen(function* () {
        const { cache } = tiered(harness)
        yield* cache.get("a")
        yield* cache.get("b")
        yield* cache.invalidate("a")
        expect(keys(harness)).toEqual(["plans/b"])
        yield* cache.clear()
        const next = tiered(harness)
        next.upstream.answer = Effect.fail("503")
        expect(yield* Effect.flip(next.cache.get("b"))).toBe("503")
      })
    )
  })

  // admits: integration: a storage failure that costs the caller its answer, or an invalidation that failed and looked done
  it("answers from the lookup when storage fails, and dies when an invalidation does", async () => {
    const harness = makeTestDurableObjectState()
    await run(
      Effect.gen(function* () {
        const { cache } = tiered(harness)
        yield* cache.get("a")
        harness.sqliteDb.exec("ALTER TABLE _hera_cache RENAME COLUMN namespace TO ns")
        const next = tiered(harness)
        expect(yield* next.cache.get("a")).toEqual(grant("pro"))
        expect(next.upstream.lookups).toBe(1)
        expect(Exit.hasDies(yield* Effect.exit(next.cache.invalidate("a")))).toBe(true)
      })
    )
  })

  // admits: integration: a lookup that settles after a purge bringing the table back to an emptied object
  it("leaves a purged object empty", async () => {
    const harness = makeTestDurableObjectState()
    const { cache, tenant, upstream } = tiered(harness)
    await run(cache.get("a"))
    upstream.answer = Effect.as(Effect.promise(() => tenant.purgeStorage()), grant("free"))
    expect(await run(cache.get("b"))).toEqual(grant("free"))
    expect(tables(harness)).toEqual([])
  })
})
