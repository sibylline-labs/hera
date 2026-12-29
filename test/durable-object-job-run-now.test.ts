import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, it } from "vitest"
import { Hera, HeraJobError, type HeraJobRegistry, type HeraJobScheduler } from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = Date.UTC(2026, 9, 29, 12, 0, 0)
const NEXT_EXPORT_AT = Date.UTC(2026, 9, 30, 3, 0, 0)
const BACKOFF_MS = 15_000

class ExportDO extends Hera.KeyedDurableObject.configure({ service: "run-now-test", alarmErrorBackoffMs: BACKOFF_MS }) {
  static readonly jobs = {
    export: (nowMs: number, self: ExportDO) => self.export(nowMs),
  } satisfies HeraJobRegistry<ExportDO>
  declare readonly jobs: HeraJobScheduler<keyof typeof ExportDO.jobs>

  readonly runs: Array<number> = []
  answer: number | null = null
  body: () => Promise<void> = () => Promise.resolve()

  async export(nowMs: number): Promise<number | null> {
    this.runs.push(nowMs)
    await this.body()
    return this.answer
  }
}

function make() {
  const logs: Array<Record<string, unknown>> = []
  const harness = makeTestDurableObjectState({ idName: "export", initialTimeMs: T0 })
  const exporter = new ExportDO(harness.state, {}, { sink: (_line, entry) => logs.push(entry) })
  return { harness, exporter, logs }
}

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

function jobErrorOf(exit: Exit.Exit<unknown, unknown>): string | undefined {
  const failure = Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined
  return failure !== undefined && HeraJobError.is(failure.error) ? failure.error.reason : undefined
}

describe("jobs.runNow", () => {
  // admits: integration: an early run moves, drops or strands the cron row it ran beside
  it("runs a cron job due far ahead once, and leaves its cron and next due time", async () => {
    const { harness, exporter } = make()
    Effect.runSync(exporter.jobs.schedule("export", "0 3 * * *"))
    const stored = () => harness.sqliteDb.prepare("SELECT name, due_at, cron FROM _hera_jobs").all()
    const before = stored()

    await Effect.runPromise(exporter.jobs.runNow("export"))
    expect(exporter.runs).toEqual([T0])
    expect(stored()).toEqual(before)
    expect(harness.getScheduledAlarm()).toBe(NEXT_EXPORT_AT)

    harness.setClock(NEXT_EXPORT_AT)
    await exporter.alarm()
    expect(exporter.runs).toEqual([T0, NEXT_EXPORT_AT])
  })

  // admits: integration: a failed run reports success, or is not retried; the row after an awaited handler
  it("fails its caller when the handler fails, logs it, and leaves the retry to the alarm", async () => {
    const { harness, exporter, logs } = make()
    Effect.runSync(exporter.jobs.schedule("export", "0 3 * * *"))
    exporter.body = () => Promise.reject(new Error("bucket down"))
    const exit = await Effect.runPromiseExit(exporter.jobs.runNow("export"))
    expect(jobErrorOf(exit)).toBe("The job's handler failed")
    expect(logs.filter((entry) => entry.msg === "hera.jobs.failed")).toHaveLength(1)
    expect(harness.getScheduledAlarm()).toBe(T0 + BACKOFF_MS)

    exporter.body = () => Promise.resolve()
    harness.setClock(T0 + BACKOFF_MS)
    await exporter.alarm()
    expect(exporter.jobs.nextAt("export")).toBe(NEXT_EXPORT_AT)
  })

  // admits: integration: a job with no row loses its answer, or leaves a row behind when it is done
  it("runs a job that holds no row, and keeps the time it answers", async () => {
    const { harness, exporter } = make()
    await Effect.runPromise(exporter.jobs.runNow("export"))
    expect(exporter.jobs.nextAt("export")).toBeNull()

    exporter.answer = T0 + 60_000
    await Effect.runPromise(exporter.jobs.runNow("export"))
    expect(exporter.jobs.nextAt("export")).toBe(T0 + 60_000)
    expect(harness.getScheduledAlarm()).toBe(T0 + 60_000)
  })

  // admits: boundary-io: an operator's mistyped name creates storage or passes for a run
  it("refuses an unregistered name and writes nothing", async () => {
    const { exporter } = make()
    const exit = await Effect.runPromiseExit((exporter.jobs as HeraJobScheduler<string>).runNow("exprot"))
    expect(jobErrorOf(exit)).toBe("No handler is registered for this job name")
    expect(exporter.isInitialized()).toBe(false)
  })

  // admits: integration: one job runs twice at once, from a second call or from the alarm; interleaving
  it("never runs beside itself: a second call is refused, and a pass past the lease puts the row off", async () => {
    const { harness, exporter } = make()
    Effect.runSync(exporter.jobs.schedule("export", "0 3 * * *"))
    const { open, opened } = gate()
    exporter.body = () => opened
    const first = Effect.runPromise(exporter.jobs.runNow("export"))
    expect(exporter.runs).toHaveLength(1)
    expect(harness.getScheduledAlarm()).toBe(T0 + BACKOFF_MS)

    expect(jobErrorOf(await Effect.runPromiseExit(exporter.jobs.runNow("export")))).toBe("The job is already running")

    harness.setClock(T0 + BACKOFF_MS)
    await exporter.alarm()
    expect(exporter.runs).toHaveLength(1)
    expect(harness.getScheduledAlarm()).toBe(T0 + 2 * BACKOFF_MS)

    open()
    await first
    expect(exporter.jobs.nextAt("export")).toBe(NEXT_EXPORT_AT)
    expect(harness.getScheduledAlarm()).toBe(NEXT_EXPORT_AT)
  })

  // admits: integration: a run that outlives a purge writes to, or re-arms, an emptied object
  it("writes nothing when storage is purged during the run", async () => {
    const { harness, exporter } = make()
    exporter.answer = T0 + 60_000
    exporter.body = async () => harness.state.storage.deleteAll()
    await Effect.runPromise(exporter.jobs.runNow("export"))
    expect(exporter.isInitialized()).toBe(false)
  })
})
