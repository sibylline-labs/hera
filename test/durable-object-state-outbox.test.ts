import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import {
  Hera,
  type HeraKeyedSyncTx,
  type HeraStateOutboxInput,
  type HeraStateOutboxRecord,
  type HeraTenantDurableObjectOptions,
  RequestId,
  SyncTx,
} from "../src/index"
import type { HeraStateOutboxSinkResult } from "../src/server/durable-object/index"
import { withTestCtx } from "../src/testing/index"
import { HeraTest, makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
/** Joined at run time, so no source line holds a whole token. */
const FAKE_KEY = ["sk", "live", "abcdefghijklmnop"].join("_")
const REQ = RequestId.make("req_01JAW4B8X7H2M9Q5R8T3V6Y1Z0")

class RunsDO extends Hera.TenantDurableObject.configure({
  service: "runs",
  migrations: [{ version: 1, name: "001_runs", sql: "CREATE TABLE runs (id TEXT PRIMARY KEY, state TEXT NOT NULL)" }],
}) {}

type Harness = ReturnType<typeof makeTestDurableObjectState>
type Deliver = (records: ReadonlyArray<HeraStateOutboxRecord>) => HeraStateOutboxSinkResult

function setup(deliver?: Deliver, options?: HeraTenantDurableObjectOptions) {
  const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
  const lines: Array<Record<string, unknown>> = []
  const make = (over?: Deliver) => {
    const sink = over ?? deliver
    return new RunsDO(harness.state, {}, {
      sink: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
      ...(sink === undefined ? {} : { deliverStateOutboxBatch: sink }),
      ...options,
    })
  }
  const logged = (msg: string) => lines.filter((line) => JSON.stringify(line).includes(`"${msg}"`))
  return { harness, make, tenant: make(), lines, logged }
}

const transact = <A, E>(tenant: RunsDO, body: (tx: HeraKeyedSyncTx) => Effect.Effect<A, E>) =>
  tenant.runWithTenantCtx(tenant.db.transactWithOutbox(body as never) as Effect.Effect<A, E>)

const stage = (tenant: RunsDO, input: HeraStateOutboxInput) => transact(tenant, (tx) => tx.stageState(input))

const pending = (tenant: RunsDO) =>
  tenant.getPendingStateOutboxRecords().map(({ channel, key, version, payload }) => [channel, key, version, payload])

const deferred = () => {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

describe("staging the latest state", () => {
  // admits: integration: the state, its version and the domain write part ways on a rollback; they share one runtime transaction
  it("commits with the domain write, and rolls back with it, version included", async () => {
    const { harness, tenant } = setup()
    const settle = (state: string, fail: boolean) =>
      Effect.runPromiseExit(
        tenant.db.transactWithOutbox(function* (tx) {
          yield* tx.exec("INSERT OR REPLACE INTO runs (id, state) VALUES ('r1', ?)", [state])
          yield* tx.stageState({ channel: "runs", key: "r1", payload: { state } })
          if (fail) yield* tx.die(new Error("roll back"))
        })
      )
    await settle("running", false)
    expect((await settle("settled", true))._tag).toBe("Failure")
    expect(pending(tenant)).toEqual([["runs", "r1", 1, { state: "running" }]])
    expect(harness.sqliteDb.prepare("SELECT state FROM runs").all()).toEqual([{ state: "running" }])

    await settle("settled", false)
    expect(pending(tenant)).toEqual([["runs", "r1", 2, { state: "settled" }]])
    expect(HeraTest.inspectStateOutbox(harness)).toEqual(tenant.getPendingStateOutboxRecords())
  })

  // admits: integration: coalescing keeps the old attempts, error or origin; the upsert merges a stored row
  it("replaces the pending row of the same channel and key, and no other", async () => {
    const { harness, tenant } = setup(() => Promise.reject(new Error("down")))
    await stage(tenant, { key: "k", payload: { n: 1 } })
    await tenant.alarm()
    expect(tenant.getPendingStateOutboxRecords()[0]).toMatchObject({ attempts: 1, lastError: "down", nextAttemptAt: T0 + 1_000 })

    harness.advanceClock(10)
    await stage(tenant, { channel: "other", key: "k", payload: { n: 9 } })
    await Effect.runPromise(
      tenant.db
        .transactWithOutbox((tx) => tx.stageState({ key: "k", payload: { n: 2 } }))
        .pipe(Effect.withSpan("rpc.runs.write"), withTestCtx({ requestId: REQ }))
    )
    expect(pending(tenant)).toEqual([
      ["other", "k", 2, { n: 9 }],
      ["default", "k", 3, { n: 2 }],
    ])
    expect(tenant.getPendingStateOutboxRecords()[1]).toMatchObject({
      attempts: 0,
      lastError: null,
      nextAttemptAt: T0 + 10,
      requestId: REQ,
      traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/),
    })
  })

  // admits: integration: a coalescing write loses the sooner time or ignores an explicit one, and the alarm follows the stored value
  it("keeps the sooner send time, and lets an explicit availableAt replace it", async () => {
    const { harness, tenant } = setup()
    const dueAt = () => tenant.getPendingStateOutboxRecords()[0]?.nextAttemptAt
    await stage(tenant, { key: "k", payload: 1, availableAt: T0 + 5_000 })
    expect([dueAt(), harness.getScheduledAlarm(), tenant.getNextCompositeAlarmAt()]).toEqual([T0 + 5_000, T0 + 5_000, T0 + 5_000])
    await stage(tenant, { key: "k", payload: 2, availableAt: T0 + 9_000 })
    expect(dueAt()).toBe(T0 + 9_000)
    await stage(tenant, { key: "k", payload: 3 })
    expect(dueAt()).toBe(T0)
    harness.advanceClock(2_000)
    await stage(tenant, { key: "k", payload: 4 })
    expect(dueAt()).toBe(T0)
  })

  // admits: integration: a state staged alone, or by a nested transaction, never wakes the object; the arm reads a runtime counter
  it("arms the alarm for a commit that staged only a state", async () => {
    const { harness, tenant } = setup()
    await tenant.runWithTenantCtx(tenant.db.transactSync(SyncTx.succeed(undefined)))
    expect(harness.setAlarmCalls).toEqual([])
    await tenant.runWithTenantCtx(
      tenant.db.transactWithOutbox(tenant.db.transactSync((tx) => tx.stageState({ key: "k", payload: 1 })))
    )
    expect(harness.setAlarmCalls).toEqual([T0 + 1])
  })

  // admits: integration: a version reused after an acknowledgement or a restart is refused by a receiver that fences on it
  it("never reuses a version after an acknowledgement or on a new instance", async () => {
    const sent: Array<number> = []
    const { make, tenant } = setup((records) => void sent.push(...records.map((r) => r.version)))
    await stage(tenant, { key: "k", payload: 1 })
    await tenant.alarm()
    expect(tenant.getPendingStateOutboxRecords()).toEqual([])

    const woken = make()
    await stage(woken, { key: "k", payload: 2 })
    await woken.alarm()
    await stage(woken, { key: "j", payload: 3 })
    await woken.alarm()
    expect(sent).toEqual([1, 2, 3])
  })

  // admits: integration: an empty key coalesces unrelated states into one row, and a payload with no JSON form breaks the insert
  it("refuses an empty key, and stores null for a payload with no JSON form", async () => {
    const { tenant } = setup()
    await expect(stage(tenant, { key: " ", payload: 1 })).rejects.toMatchObject({ operation: "stageState" })
    expect(tenant.getPendingStateOutboxRecords()).toEqual([])
    await stage(tenant, { key: "k", payload: () => 1 })
    expect(pending(tenant)).toEqual([["default", "k", 1, null]])
  })
})

describe("delivering against the version that was sent", () => {
  // admits: integration: a state written during a delivery is deleted by the older acknowledgement, or delayed by its failure; an interleaving
  it.each(["acknowledged", "failed"])("keeps a state staged while the older version is %s", async (outcome) => {
    const { open, opened } = deferred()
    const sent: Array<unknown> = []
    const { tenant } = setup(async (records) => {
      sent.push(...records.map((r) => [r.version, r.payload]))
      if (records[0]?.version !== 1) return
      await opened
      if (outcome === "failed") throw new Error("late")
    })
    await stage(tenant, { key: "k", payload: "old" })
    const pass = tenant.alarm()
    await stage(tenant, { key: "k", payload: "new" })
    open()
    await pass
    expect(tenant.getPendingStateOutboxRecords()).toMatchObject([{ version: 2, payload: "new", attempts: 0, nextAttemptAt: T0 }])

    await tenant.alarm()
    expect(sent).toEqual([[1, "old"], [2, "new"]])
    expect(tenant.getPendingStateOutboxRecords()).toEqual([])
  })

  // admits: integration: one refused entry holds back or drops the rest, or its backoff ends before the slow delivery did; clock and stored rows
  it("backs off only the entries a report names, from the clock at failure time", async () => {
    const { harness, tenant } = setup((records) => {
      harness.advanceClock(60_000)
      return { failed: records.filter((r) => r.key === "b").map((r) => ({ channel: r.channel, key: r.key, reason: "no" })) }
    })
    for (const key of ["a", "b", "c"]) await stage(tenant, { key, payload: key })
    expect(await tenant.runWithTenantCtx(tenant.drainStateOutbox())).toEqual({
      drained: 2,
      failed: 1,
      remaining: 1,
      nextRetryAt: T0 + 61_000,
    })
    expect(tenant.getPendingStateOutboxRecords()).toMatchObject([{ key: "b", attempts: 1, lastError: "no" }])
  })

  // admits: integration: a long outage drops the state, outgrows the cap, or leaks it to the log; attempts accumulate over passes
  it("retries for ever on a capped delay, and escalates past the threshold without the payload", async () => {
    let up = false
    const { harness, tenant, lines, logged } = setup(
      () => (up ? undefined : Promise.reject(new Error(`refused ${FAKE_KEY}`))),
      { stateOutboxAlertAfterAttempts: 3, stateOutboxBackoff: { baseDelayMs: 1_000, maxDelayMs: 4_000 } }
    )
    await stage(tenant, { channel: "runs", key: "r1", payload: { note: "patient-zero" } })
    const delays: Array<number> = []
    for (let i = 0; i < 25; i += 1) {
      await tenant.alarm()
      const nextAt = tenant.getPendingStateOutboxRecords()[0]?.nextAttemptAt ?? Number.NaN
      delays.push(nextAt - harness.nowMs())
      harness.setClock(nextAt)
    }
    expect(delays.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 4_000])
    expect(tenant.getPendingStateOutboxRecords()).toMatchObject([{ attempts: 25, version: 1 }])
    expect(logged("hera.state_outbox.flush_failed")).toHaveLength(25)
    expect(logged("hera.state_outbox.stalled")).toHaveLength(23)
    expect(JSON.stringify(logged("hera.state_outbox.stalled")[0])).toContain('"r1"')
    expect(JSON.stringify(lines)).not.toContain("patient-zero")
    expect(JSON.stringify(lines)).not.toContain(FAKE_KEY)

    up = true
    await tenant.alarm()
    expect(tenant.getPendingStateOutboxRecords()).toEqual([])
  })

  // admits: integration: a class with no sink, or a rejection with no value, reads as delivered and the state is lost
  it.each([
    ["no sink is configured", undefined],
    ["the sink rejects with nothing", () => Promise.reject()],
  ] as ReadonlyArray<[string, Deliver | undefined]>)("keeps the state when %s", async (_name, deliver) => {
    const { tenant } = setup(deliver)
    await stage(tenant, { key: "k", payload: 1 })
    await tenant.alarm()
    expect(tenant.getPendingStateOutboxRecords()).toMatchObject([{ attempts: 1 }])
  })
})

describe("storage lifecycle", () => {
  const tables = (harness: Harness) => harness.sqliteDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()

  // admits: integration: the pass reads or re-creates tables after a purge that landed while the sink awaited
  it("stops when the object is purged during a delivery", async () => {
    const { harness, tenant, logged } = setup(async () => {
      await tenant.purgeStorage()
      throw new Error("too late")
    })
    await stage(tenant, { key: "k", payload: 1 })
    await tenant.alarm()
    expect(tables(harness)).toEqual([])
    expect(tenant.getPendingStateOutboxRecords()).toEqual([])
    expect(logged("hera.state_outbox.flush_failed")).toEqual([])
    expect(logged("hera.alarm.defect")).toEqual([])
  })

  // admits: integration: an object created before these tables fails its alarm or its first stage; only a wake over stored state shows it
  it("an object from before these tables gains them on wake, with its rows and migrations kept", async () => {
    const { harness, make, tenant } = setup()
    await tenant.runWithTenantCtx(tenant.db.exec("INSERT INTO runs (id, state) VALUES ('r1', 'running')"))
    harness.sqliteDb.exec("DROP TABLE _hera_state_outbox; DROP TABLE _hera_state_outbox_seq")

    const woken = make()
    expect(woken.getNextCompositeAlarmAt()).toBeNull()
    await stage(woken, { key: "k", payload: 1 })
    expect(pending(woken)).toEqual([["default", "k", 1, 1]])
    expect(woken.getAppliedMigrations()).toHaveLength(1)
    expect(harness.sqliteDb.prepare("SELECT id FROM runs").all()).toEqual([{ id: "r1" }])
  })

  // admits: integration: a pass lost after its handoff takes its states with it; two instances over one database
  it("a handed-off pass keeps its states, and a new instance delivers them", async () => {
    const { opened } = deferred()
    const { make, tenant, logged } = setup(() => opened, { alarmHandoffMs: 10 })
    await stage(tenant, { key: "k", payload: 1 })
    await tenant.alarm()
    expect(logged("hera.alarm.handoff")).toHaveLength(1)
    expect(pending(tenant)).toEqual([["default", "k", 1, 1]])

    const sent: Array<number> = []
    const woken = make((records) => void sent.push(...records.map((r) => r.version)))
    await woken.alarm()
    expect(sent).toEqual([1])
    expect(woken.getPendingStateOutboxRecords()).toEqual([])
  })
})

describe("the event outbox beside it", () => {
  // admits: integration: a delivery that fails late is retried at once, with no backoff; the clock moves during the pass
  it("backs a failed record off from the clock at failure time", async () => {
    const { harness, tenant } = setup(undefined, {
      deliverOutboxBatch: () => {
        harness.advanceClock(60_000)
        throw new Error("late")
      },
    })
    await transact(tenant, (tx) => tx.enqueueOutbox({ id: "e1", type: "run.settled@1", payload: {} }))
    await tenant.alarm()
    expect(tenant.getNextOutboxRetryAt()).toBe(T0 + 61_000)
  })
})
