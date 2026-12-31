import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, HeraConfig, HeraSqlCostDial, type HeraMigration, type HeraSqlCostSample } from "../src/index"
import { HeraTest } from "../src/testing/durable-object/index"

const MIGRATIONS: ReadonlyArray<HeraMigration> = [
  { version: 1, name: "001_items", sql: "CREATE TABLE items (id TEXT PRIMARY KEY)" },
]
const BASE = "https://logfire.test"

/** A Logfire serving `answer`, a dial reading it, and a DO metered by the dial. */
function setup() {
  const logfire = { value: {} as unknown, status: 200, broken: false, calls: [] as Array<string> }
  const fetch = (async (input: RequestInfo | URL) => {
    logfire.calls.push(String(input))
    const body = { latest_version: { serialized_value: JSON.stringify(logfire.value) } }
    return new Response(JSON.stringify(body), { status: logfire.status })
  }) as typeof globalThis.fetch
  const clock = { now: 0 }
  // A 1 ms reader TTL, so the dial's own `refreshMs` is what these tests step over.
  const readers = HeraConfig.dialReaders({ fetch, ttlMs: 1 })
  const dial = HeraSqlCostDial.make({
    variables: () => {
      if (logfire.broken) throw new Error("no reader")
      return readers.reader({ token: "read-key", base: BASE })
    },
    refreshMs: 1000,
  })
  const samples: Array<HeraSqlCostSample> = []
  class ItemsDO extends Hera.TenantDurableObject.configure({ service: "items", migrations: MIGRATIONS }) {}
  const harness = HeraTest.tenantDoHarness(ItemsDO, {
    now: () => clock.now,
    sqlCost: { thresholds: dial, observe: (sample) => void samples.push(sample) },
  })
  let next = 0
  /** Writes ten rows and answers whether that statement was hot. */
  const writeTen = () => {
    // hera-allow: raw-effect-run
    Effect.runSync(
      harness.instance.db.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10) INSERT INTO items (id) SELECT '${next++}-' || i FROM n`
      )
    )
    return samples[samples.length - 1]!.hot
  }
  /** Lets a scheduled read finish, past both the reader's TTL and, with `ms`, the dial's. */
  const settle = async (ms = 0) => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    clock.now += ms
  }
  return { logfire, writeTen, settle }
}

describe("HeraSqlCostDial", () => {
  // admits: algorithmic: a refresh that fetches inside the sample puts I/O on the statement path
  it("starts no read until the statement has returned", async () => {
    const t = setup()
    expect(t.writeTen()).toBe(false)
    expect(t.logfire.calls).toEqual([])
    await t.settle()
    expect(t.logfire.calls).toEqual([`${BASE}/v1/variables/${HeraSqlCostDial.variable}/`])
  })

  // admits: integration: the value crosses Logfire reader, dial and a live object's meter
  it("a changed variable moves the threshold on the same object, one read per refreshMs", async () => {
    const t = setup()
    t.logfire.value = { rowsWritten: 5 }
    expect(t.writeTen()).toBe(false)
    await t.settle()
    expect(t.writeTen()).toBe(true)
    t.logfire.value = { rowsWritten: 11 }
    expect(t.writeTen()).toBe(true)
    expect(t.logfire.calls).toHaveLength(1)
    await t.settle(1000)
    t.writeTen()
    await t.settle()
    expect(t.writeTen()).toBe(false)
    expect(t.logfire.calls).toHaveLength(2)
  })

  // admits: boundary-io: a failed or refused read that keeps a dialled value or throws into the statement
  it.each<[string, (logfire: ReturnType<typeof setup>["logfire"]) => void]>([
    ["HTTP 500", (logfire) => void (logfire.status = 500)],
    ["a refused value", (logfire) => void (logfire.value = { rowsWritten: 0 })],
    ["a reader that throws", (logfire) => void (logfire.broken = true)],
  ])("keeps 250 / 50 after %s", async (_, fail) => {
    const t = setup()
    t.logfire.value = { rowsWritten: 5 }
    t.writeTen()
    await t.settle()
    expect(t.writeTen()).toBe(true)
    fail(t.logfire)
    await t.settle(1000)
    t.writeTen()
    await t.settle()
    expect(t.writeTen()).toBe(false)
  })
})
