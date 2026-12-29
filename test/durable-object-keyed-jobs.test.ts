import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, it } from "vitest"
import { Hera, HeraJobError, type HeraJobRegistry, type HeraJobScheduler, SyncTx } from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = Date.UTC(2026, 9, 29, 12, 0, 0)
const MINUTE = 60_000
const BACKOFF_MS = 15_000

class SweepsDO extends Hera.KeyedDurableObject.configure({ service: "keyed-jobs-test", alarmErrorBackoffMs: BACKOFF_MS }) {
  static readonly jobs = {
    sweep: (nowMs: number, self: SweepsDO, keys: ReadonlyArray<string>) => self.fire("sweep", nowMs, keys),
    other: (nowMs: number, self: SweepsDO, keys: ReadonlyArray<string>) => self.fire("other", nowMs, keys),
  } satisfies HeraJobRegistry<SweepsDO>
  declare readonly jobs: HeraJobScheduler<keyof typeof SweepsDO.jobs>

  readonly fires: Array<{ readonly job: string; readonly at: number; readonly keys: ReadonlyArray<string> }> = []
  answer: number | null | "throw" = null
  during: (() => void) | undefined

  async fire(job: string, at: number, keys: ReadonlyArray<string>): Promise<number | null> {
    this.fires.push({ job, at, keys })
    await Promise.resolve()
    this.during?.()
    if (this.answer === "throw") throw new Error("sweep failed")
    return this.answer
  }
}

function make() {
  const harness = makeTestDurableObjectState({ idName: "sweeps", initialTimeMs: T0 })
  return { harness, sweeps: new SweepsDO(harness.state, {}) }
}

const isJobError = (exit: Exit.Exit<unknown, unknown>): boolean =>
  Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Fail" && HeraJobError.is(reason.error))

describe("this.jobs keyed rows", () => {
  // admits: integration: keys under one name share a due time, a cron or a cancel across alarm passes
  it("fires two keys on their own crons, and cancelling one leaves the other armed", async () => {
    const { harness, sweeps } = make()
    Effect.runSync(sweeps.jobs.schedule("sweep", "a", "*/5 * * * *"))
    Effect.runSync(sweeps.jobs.schedule("sweep", "b", "*/7 * * * *"))
    expect(harness.getScheduledAlarm()).toBe(T0 + 5 * MINUTE)

    harness.setClock(T0 + 5 * MINUTE)
    await sweeps.alarm()
    expect(sweeps.fires).toEqual([{ job: "sweep", at: T0 + 5 * MINUTE, keys: ["a"] }])
    expect(harness.getScheduledAlarm()).toBe(T0 + 7 * MINUTE)

    harness.setClock(T0 + 7 * MINUTE)
    await sweeps.alarm()
    expect(sweeps.fires.at(-1)).toEqual({ job: "sweep", at: T0 + 7 * MINUTE, keys: ["b"] })
    expect(sweeps.jobs.rows("sweep")).toEqual([
      { key: "a", dueAt: T0 + 10 * MINUTE, cron: "*/5 * * * *" },
      { key: "b", dueAt: T0 + 14 * MINUTE, cron: "*/7 * * * *" },
    ])

    Effect.runSync(sweeps.jobs.cancel("sweep", "a"))
    expect(sweeps.jobs.nextAt("sweep", "a")).toBeNull()
    harness.setClock(T0 + 10 * MINUTE)
    await sweeps.alarm()
    expect(sweeps.fires).toHaveLength(2)
    expect(harness.getScheduledAlarm()).toBe(T0 + 14 * MINUTE)

    harness.setClock(T0 + 14 * MINUTE)
    await sweeps.alarm()
    expect(sweeps.fires.at(-1)).toEqual({ job: "sweep", at: T0 + 14 * MINUTE, keys: ["b"] })
  })

  // admits: integration: due keys split into several calls, lose their order, or mix with the job's own row
  it("gives one run every due key, by due time then key, apart from the job's own row", async () => {
    const { harness, sweeps } = make()
    Effect.runSync(sweeps.jobs.schedule("sweep", "z", T0 + 1))
    Effect.runSync(sweeps.jobs.schedule("sweep", "b", T0 + 2))
    Effect.runSync(sweeps.jobs.schedule("sweep", "a", T0 + 2))
    Effect.runSync(sweeps.jobs.schedule("sweep", "later", T0 + MINUTE))
    Effect.runSync(sweeps.jobs.schedule("sweep", T0 + 1))
    Effect.runSync(sweeps.jobs.schedule("other", "a", T0 + 1))
    harness.setClock(T0 + 10)
    await sweeps.alarm()
    expect(sweeps.fires.map(({ job, keys }) => [job, ...keys])).toEqual([["other", "a"], ["sweep"], ["sweep", "z", "a", "b"]])
    // Answered `null`: every key that ran is done.
    expect(sweeps.jobs.rows("sweep").map(({ key }) => key)).toEqual(["later"])
    expect(sweeps.jobs.earliestAt()).toBe(T0 + MINUTE)
  })

  // admits: integration: a failed run loses its keys or their crons; lease and backoff over stored rows
  it("brings every key of a failed run back after the backoff", async () => {
    const { harness, sweeps } = make()
    Effect.runSync(sweeps.jobs.schedule("sweep", "a", "*/5 * * * *"))
    Effect.runSync(sweeps.jobs.schedule("sweep", "b", T0 + 5 * MINUTE))
    sweeps.answer = "throw"
    harness.setClock(T0 + 5 * MINUTE)
    await sweeps.alarm()
    const retryAt = T0 + 5 * MINUTE + BACKOFF_MS
    expect(sweeps.jobs.rows("sweep").map(({ dueAt }) => dueAt)).toEqual([retryAt, retryAt])
    expect(harness.getScheduledAlarm()).toBe(retryAt)

    sweeps.answer = null
    harness.setClock(retryAt)
    await sweeps.alarm()
    expect(sweeps.fires.at(-1)?.keys).toEqual(["a", "b"])
    expect(sweeps.jobs.rows("sweep")).toEqual([{ key: "a", dueAt: T0 + 10 * MINUTE, cron: "*/5 * * * *" }])
  })

  // admits: integration: a write that lands mid-run is overwritten by the run's answer; interleaving
  it("keeps a key's schedule and cancel that land while its run awaits", async () => {
    const { sweeps } = make()
    for (const key of ["a", "b", "c"]) Effect.runSync(sweeps.jobs.schedule("sweep", key, T0))
    sweeps.answer = T0 + MINUTE
    sweeps.during = () => {
      Effect.runSync(sweeps.jobs.schedule("sweep", "a", T0 + 5_000))
      Effect.runSync(sweeps.jobs.cancel("sweep", "b"))
    }
    await sweeps.alarm()
    expect(sweeps.jobs.rows("sweep").map(({ key, dueAt }) => [key, dueAt])).toEqual([["a", T0 + 5_000], ["c", T0 + MINUTE]])
  })

  // admits: integration: a key cancelled by an earlier job of the same pass still runs
  it("does not run a key cancelled before its run starts", async () => {
    const { harness, sweeps } = make()
    Effect.runSync(sweeps.jobs.schedule("other", "x", T0))
    Effect.runSync(sweeps.jobs.schedule("sweep", "a", T0 + 1))
    sweeps.during = () => Effect.runSync(sweeps.jobs.cancel("sweep", "a"))
    harness.setClock(T0 + 1)
    await sweeps.alarm()
    expect(sweeps.fires.map(({ job }) => job)).toEqual(["other"])
  })

  // admits: integration: SyncEffect composition, and ensure moving a waiting key
  it("rolls back with the caller's transaction, and ensure keeps a waiting key's time", () => {
    const { sweeps } = make()
    const { jobs } = sweeps
    const failed = Effect.runSyncExit(
      sweeps.db.transactSync(function* () {
        yield* jobs.schedule("sweep", "a", T0 + 1_000)
        return yield* SyncTx.fail(new Error("abort"))
      })
    )
    expect(Exit.isFailure(failed)).toBe(true)
    expect(jobs.rows("sweep")).toEqual([])

    Effect.runSync(jobs.ensure("sweep", "a", T0 + 1_000))
    Effect.runSync(jobs.ensure("sweep", "a", T0 + 500))
    expect(jobs.nextAt("sweep", "a")).toBe(T0 + 1_000)
    expect(jobs.nextAt("sweep")).toBeNull()
  })

  // admits: boundary-io: a blank key or a bad cron from runtime input writes a row
  it("refuses a blank key, a bad cron and an unregistered name", () => {
    const { sweeps } = make()
    const loose = sweeps.jobs as HeraJobScheduler<string>
    for (const effect of [
      loose.schedule("sweep", " ", T0),
      loose.schedule("sweep", "a", "not a cron"),
      loose.ensure("nope", "a", T0),
    ]) {
      expect(isJobError(Effect.runSyncExit(effect))).toBe(true)
    }
    expect(sweeps.isInitialized()).toBe(false)
  })

  // admits: boundary-io: storage written by a build without the table; stored rows and schema across versions
  it("gives an object made before keyed rows the table on wake, its named rows untouched", async () => {
    const { harness, sweeps } = make()
    Effect.runSync(sweeps.jobs.schedule("sweep", "*/5 * * * *"))
    harness.sqliteDb.exec("DROP TABLE _hera_job_keys")
    const stored = () => harness.sqliteDb.prepare("SELECT * FROM _hera_jobs").all()
    const before = stored()

    const woken = new SweepsDO(harness.state, {})
    expect(stored()).toEqual(before)
    Effect.runSync(woken.jobs.schedule("sweep", "a", T0 + MINUTE))
    expect(harness.getScheduledAlarm()).toBe(T0 + MINUTE)
    harness.setClock(T0 + MINUTE)
    await woken.alarm()
    expect(woken.fires.map(({ keys }) => keys)).toEqual([["a"]])
    expect(woken.jobs.nextAt("sweep")).toBe(T0 + 5 * MINUTE)
  })

  // admits: boundary-io: keyed rows of a job another build registered loop forever, or their keys reach a log
  it("drops the due keys of a job no handler is registered for, and logs their count", async () => {
    const logs: Array<Record<string, unknown>> = []
    const harness = makeTestDurableObjectState({ idName: "sweeps", initialTimeMs: T0 })
    const sweeps = new SweepsDO(harness.state, {}, { sink: (_line, entry) => logs.push(entry) })
    Effect.runSync(sweeps.jobs.schedule("sweep", "a", T0 + MINUTE))
    harness.sqliteDb.exec(`INSERT INTO _hera_job_keys (name, key, due_at, gen, cron) VALUES ('gone', 'installer-7', ${T0}, 1, NULL)`)
    await sweeps.alarm()
    const unknown = logs.filter((entry) => entry.msg === "hera.jobs.unknown")
    expect(unknown).toMatchObject([{ job: "gone", keys: 1 }])
    expect(JSON.stringify(logs)).not.toContain("installer-7")
    expect(sweeps.jobs.earliestAt()).toBe(T0 + MINUTE)
  })
})
