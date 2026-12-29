import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import {
  type AlarmDriver,
  Hera,
  type HeraJobRegistry,
  type HeraTenantDurableObjectOptions,
  SyncTx,
} from "../src/index"
import { resolveAlarmSettings } from "../src/server/durable-object/outbox/options"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
const HANDOFF_MS = 20
const FALLBACK_MS = 15_000
const BACKOFF_MS = 30_000

type JobAnswer = (self: HandoffDO, nowMs: number) => Promise<number | null> | number | null

/** The default driver with every `set` recorded, and a job body and purge teardown each test supplies. */
class HandoffDO extends Hera.TenantDurableObject.configure({ service: "handoff-test", alarmErrorBackoffMs: BACKOFF_MS }) {
  static readonly jobs = {
    a: (nowMs: number, self: HandoffDO) => self.runJob("a", nowMs),
    b: (nowMs: number, self: HandoffDO) => self.runJob("b", nowMs),
    c: (nowMs: number, self: HandoffDO) => self.runJob("c", nowMs),
  } satisfies HeraJobRegistry<HandoffDO>

  readonly sets: Array<number> = []
  readonly events: Array<string> = []
  readonly answers: Partial<Record<string, JobAnswer>> = {}
  failSet = false
  purgeGate: Promise<void> | undefined

  runJob(name: string, nowMs: number): Promise<number | null> {
    this.events.push(`start ${name}`)
    return Promise.resolve(this.answers[name]?.(this, nowMs) ?? null).finally(() => this.events.push(`end ${name}`))
  }

  protected override createAlarmDriver(): AlarmDriver {
    const platform = super.createAlarmDriver()
    return {
      get: platform.get,
      clear: platform.clear,
      set: async (atMs) => {
        if (this.failSet) throw new Error("no alarm for you")
        this.sets.push(atMs)
        await platform.set(atMs)
      },
    }
  }

  protected override deliverOutboxBatch(records: ReadonlyArray<{ readonly id: string }>): void {
    for (const record of records) this.events.push(`sent ${record.id}`)
  }

  protected override beforePurge() {
    return this.purgeGate
  }

  hostPass(): Promise<number | null> {
    return this.runCompositePass()
  }
}

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect)
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

function make(options?: HeraTenantDurableObjectOptions) {
  const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
  const lines: Array<string> = []
  const sink = (line: string): void => void lines.push(line)
  const tenantDo = new HandoffDO(harness.state, {}, { alarmHandoffMs: HANDOFF_MS, sink, ...options })
  return { harness, tenantDo, logged: (msg: string) => lines.filter((line) => line.includes(msg)).length }
}

const enqueue = (tenantDo: HandoffDO, id: string) =>
  tenantDo.runWithTenantCtx(
    tenantDo.db.transactWithOutbox((tx) => tx.enqueueOutbox({ id, type: "item.created@1", payload: {} }))
  )

describe("arming only when there is something to arm for", () => {
  // admits: integration: a read guarded by transactWithOutbox rewrites the platform alarm on every call; only the commit path shows it
  it("arms after a commit that enqueued, and not after an empty or rolled-back one", async () => {
    const { tenantDo } = make()
    // Something is pending, so a needless sync has a time to arm.
    await run(tenantDo.jobs.schedule("a", T0 + 9_000))
    await run(tenantDo.db.transactWithOutbox(SyncTx.succeed(undefined)))
    await Effect.runPromiseExit(
      tenantDo.db.transactWithOutbox(function* (tx) {
        yield* tx.enqueueOutbox({ id: "evt_rolled_back", type: "item.created@1", payload: {} })
        return yield* tx.die(new Error("roll back"))
      })
    )
    expect(tenantDo.sets).toEqual([T0 + 9_000])

    await tenantDo.runWithTenantCtx(
      tenantDo.db.transactWithOutbox(function* (tx) {
        yield* tx.enqueueOutbox({ id: "evt_1", type: "item.created@1", payload: {} })
        yield* tx.enqueueOutbox({ id: "evt_2", type: "item.created@1", payload: {} })
      })
    )
    expect(tenantDo.sets).toEqual([T0 + 9_000, T0 + 1])
  })

  // admits: integration: a pass that awaits re-arms in the past and re-fires at once; the clock moves during the pass
  it("clamps the post-pass arm, and the recovery arm, against the clock at arm time", async () => {
    const { harness, tenantDo } = make()
    tenantDo.answers.a = (_self, nowMs) => {
      harness.advanceClock(5_000)
      return nowMs + 1_000
    }
    await run(tenantDo.jobs.schedule("a", T0))
    await tenantDo.alarm()
    expect(tenantDo.sets.at(-1)).toBe(T0 + 5_001)
  })
})

describe("handing off a pass that outlives its alarm invocation", () => {
  // admits: integration: the second alarm runs the handler again, or the kept pass is lost; interleaving across two invocations
  it("returns with a fallback wake, and the next alarm joins the same pass", async () => {
    const { harness, tenantDo, logged } = make()
    const { open, opened } = gate()
    tenantDo.answers.a = async (_self, nowMs) => {
      await opened
      return nowMs + 60_000
    }
    await run(tenantDo.jobs.schedule("a", T0))

    await tenantDo.alarm()
    expect(tenantDo.events).toEqual(["start a"])
    expect(tenantDo.sets.at(-1)).toBe(T0 + FALLBACK_MS)
    expect(logged("hera.alarm.handoff")).toBe(1)

    // The job's lease has run out, so a second pass would run it again.
    harness.setClock(T0 + BACKOFF_MS)
    const joined = tenantDo.alarm()
    open()
    await joined
    expect(tenantDo.events).toEqual(["start a", "end a"])
    expect(tenantDo.sets.at(-1)).toBe(T0 + 60_000)
  })

  // admits: integration: a write during the kept pass moves the only wake past the fallback; the job's lease is 30 s out, the fallback 15
  it("keeps the wake at or before the fallback while the pass is kept, then arms what the pass found", async () => {
    const { tenantDo } = make()
    const { open, opened } = gate()
    tenantDo.answers.a = async (_self, nowMs) => {
      await opened
      return nowMs + 60_000
    }
    await run(tenantDo.jobs.schedule("a", T0))
    await tenantDo.alarm()
    await run(tenantDo.scheduleDomainAlarm(T0 + 3_600_000))
    expect(tenantDo.sets.at(-1)).toBe(T0 + FALLBACK_MS)

    open()
    await sleep(5)
    expect(tenantDo.sets.at(-1)).toBe(T0 + 60_000)
  })

  // admits: integration: an eviction after a handoff strands the job; the lease row is all a fresh instance has
  it("reruns the job from its lease on a fresh instance", async () => {
    const { harness, tenantDo } = make()
    tenantDo.answers.a = () => new Promise(() => undefined)
    await run(tenantDo.jobs.schedule("a", T0))
    await tenantDo.alarm()

    harness.setClock(T0 + BACKOFF_MS)
    const fresh = new HandoffDO(harness.state, {})
    await fresh.alarm()
    expect(fresh.events).toEqual(["start a", "end a"])
  })

  // admits: integration: alarm() returns cleanly with nothing armed, so the platform never retries; a rejected set at the handoff
  it("rejects when the fallback cannot be armed", async () => {
    const { tenantDo, logged } = make()
    tenantDo.answers.a = () => new Promise(() => undefined)
    await run(tenantDo.jobs.schedule("a", T0))
    tenantDo.failSet = true
    await expect(tenantDo.alarm()).rejects.toMatchObject({ name: "HeraBoundaryDefect" })
    expect(logged("hera.alarm.arm_failed")).toBe(1)
  })

  // admits: integration: a host-run pass arms behind its host, at the handoff or when the kept pass ends unwatched
  it("answers the fallback wake to a host and arms nothing", async () => {
    const { tenantDo } = make()
    const { open, opened } = gate()
    tenantDo.answers.a = async (_self, nowMs) => {
      await opened
      return nowMs + 60_000
    }
    await run(tenantDo.jobs.schedule("a", T0))
    const before = tenantDo.sets.length

    expect(await tenantDo.hostPass()).toBe(T0 + FALLBACK_MS)
    const joined = tenantDo.hostPass()
    open()
    expect(await joined).toBe(T0 + 60_000)
    expect(tenantDo.events).toEqual(["start a", "end a"])
    expect(tenantDo.sets).toHaveLength(before)
  })
})

describe("alarmMinDelayMs", () => {
  const floor = { alarmMinDelayMs: 5_000, alarmHandoffMs: 60_000 }

  // admits: integration: sub-floor writes each rewrite the durable alarm, or wait the whole floor on a warm object; timer against clock
  it("arms once at the floor for a burst, and sends the work early from memory", async () => {
    const { tenantDo } = make(floor)
    await enqueue(tenantDo, "evt_1")
    await enqueue(tenantDo, "evt_2")
    await run(tenantDo.jobs.schedule("a", T0 + 9_000))
    expect(tenantDo.sets).toEqual([T0 + 5_000])

    await sleep(20)
    expect(tenantDo.events).toEqual(["sent evt_1", "sent evt_2"])
    // The durable alarm at the floor still covers the job at +9 s.
    expect(tenantDo.sets).toEqual([T0 + 5_000])
    await tenantDo.alarm()
    expect(tenantDo.sets).toEqual([T0 + 5_000, T0 + 9_000])
  })

  // admits: integration: a failed arm is remembered as armed, so every later write skips the driver
  it("arms again after an arm that failed", async () => {
    const { tenantDo } = make(floor)
    tenantDo.failSet = true
    await run(tenantDo.jobs.schedule("a", T0 + 60_000))
    await sleep(0)
    tenantDo.failSet = false
    await run(tenantDo.jobs.schedule("b", T0 + 90_000))
    expect(tenantDo.sets).toEqual([T0 + 60_000])
  })

  // admits: integration: a pass the early timer started arms the driver while a host is waiting on it for its answer
  it("answers a host that joins an early pass, and leaves the driver alone", async () => {
    const { tenantDo } = make(floor)
    const { open, opened } = gate()
    tenantDo.answers.a = async (_self, nowMs) => {
      await opened
      return nowMs + 60_000
    }
    await run(tenantDo.jobs.schedule("a", T0))
    await sleep(20)
    expect(tenantDo.events).toEqual(["start a"])

    const joined = tenantDo.hostPass()
    open()
    expect(await joined).toBe(T0 + 60_000)
    expect(tenantDo.sets).toEqual([T0 + 5_000])
  })
})

describe("purgeStorage and the alarm timers", () => {
  // admits: integration: an early pass sends rows, or a handoff arms a wake, while the purge awaits its teardown
  it("cancels the early timer and the handoff timer before the teardown runs", async () => {
    const early = make({ alarmMinDelayMs: 5_000 })
    await enqueue(early.tenantDo, "evt_1")
    early.tenantDo.purgeGate = sleep(20)
    await early.tenantDo.purgeStorage()
    await sleep(5)
    expect(early.tenantDo.events).toEqual([])

    const late = make()
    late.tenantDo.answers.a = () => new Promise(() => undefined)
    await run(late.tenantDo.jobs.schedule("a", T0))
    void late.tenantDo.alarm()
    late.tenantDo.purgeGate = sleep(HANDOFF_MS * 2)
    const before = late.tenantDo.sets.length
    await late.tenantDo.purgeStorage()
    expect(late.logged("hera.alarm.handoff")).toBe(0)
    expect(late.tenantDo.sets).toHaveLength(before)
  })
})

describe("alarmJobConcurrency", () => {
  const seed = async (tenantDo: HandoffDO) => {
    for (const [i, name] of (["a", "b", "c"] as const).entries()) await run(tenantDo.jobs.schedule(name, T0 - 3 + i))
  }

  // admits: integration: a slow job starves the others, the cap is ignored, or one failure stops its neighbours; interleaving
  it("runs due jobs up to the cap, in due order, and keeps each job's outcome its own", async () => {
    const { tenantDo, logged } = make({ alarmJobConcurrency: 2, alarmHandoffMs: 60_000 })
    const { open, opened } = gate()
    tenantDo.answers.a = async (self, nowMs) => {
      await opened
      await run(self.jobs.schedule("a", nowMs + 1_000))
      return nowMs + 60_000
    }
    tenantDo.answers.b = () => Promise.reject(new Error("boom"))
    tenantDo.answers.c = (_self, nowMs) => {
      open()
      return nowMs + 9_000
    }
    await seed(tenantDo)
    await tenantDo.alarm()
    expect(tenantDo.events).toEqual(["start a", "start b", "end b", "start c", "end c", "end a"])
    expect(logged("hera.jobs.failed")).toBe(1)
    // a: merged with its own mid-run schedule; b: back after its lease; c: its answer.
    expect((["a", "b", "c"] as const).map((name) => tenantDo.jobs.nextAt(name))).toEqual([
      T0 + 1_000,
      T0 + BACKOFF_MS,
      T0 + 9_000,
    ])
  })

  // admits: integration: a job queued behind the cap starts on purged storage; runtime state across an await
  it("starts no further job once storage is purged", async () => {
    const { harness, tenantDo, logged } = make({ alarmJobConcurrency: 2, alarmHandoffMs: 60_000 })
    tenantDo.answers.a = async (self) => {
      await self.ctx.storage.deleteAll()
      return T0 + 1_000
    }
    tenantDo.answers.b = async () => {
      await sleep(5)
      return T0 + 1_000
    }
    await seed(tenantDo)
    await tenantDo.alarm()
    expect(tenantDo.events).not.toContain("start c")
    expect(logged("hera.alarm.defect")).toBe(0)
    expect(harness.sqliteDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([])
  })
})

// admits: algorithmic: an out-of-range or non-finite option reaches setTimeout or the pool; clamping arithmetic
it("bounds the alarm options and falls back on values that are not numbers", () => {
  const pick = (options: HeraTenantDurableObjectOptions) => {
    const { handoffMs, rearmDelayMs, minDelayMs, jobConcurrency } = resolveAlarmSettings(options)
    return [handoffMs, rearmDelayMs, minDelayMs, jobConcurrency]
  }
  const max = 14 * 60_000
  expect(pick({})).toEqual([max, 15_000, 0, 1])
  expect(pick({ alarmHandoffMs: Number.NaN, alarmMinDelayMs: Number.POSITIVE_INFINITY, alarmJobConcurrency: Number.NaN })).toEqual([max, 15_000, 0, 1])
  expect(pick({ alarmHandoffMs: 0, alarmMinDelayMs: -5, alarmJobConcurrency: 0 })).toEqual([1, 15_000, 0, 1])
  expect(pick({ alarmHandoffMs: 2 * max, alarmMinDelayMs: 20_000.7, alarmJobConcurrency: 3.9 })).toEqual([max, 20_000, 20_000, 3])
})
