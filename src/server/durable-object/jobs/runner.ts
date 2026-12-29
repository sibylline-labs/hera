import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import { liftCallbackResult } from "../../../core/fn/callback-result.js"
import { type HeraLogger } from "../../../core/logger/index.js"
import { runDueRows } from "../run-due.js"
import { summarizeRedactedReason, wrapSqlError } from "../sql/storage-adapter.js"
import { HeraSqlError } from "../types.js"
import { nextStoredCronAt } from "./cron.js"
import {
  deleteJob,
  type JobRef,
  LEASED_GENERATION,
  leaseDueKeys,
  leaseJob,
  leaseJobOrInsert,
  lowerJobDueAt,
  readDueJobs,
  readJob,
  setJobDueAt,
} from "./store.js"
import { HeraJobError, type HeraJobHandler, type HeraJobRegistry } from "./types.js"

export interface JobRunnerDeps<Self> {
  readonly storage: DurableObjectStorage
  readonly now: () => number
  readonly registry: HeraJobRegistry<Self>
  readonly self: () => Self
  /** Initialises storage on the first write; a no-op inside a transaction that already did. */
  readonly ensureStorage: () => void
  readonly isInitialized: () => boolean
  /** Arms the composite time after a write (`syncCompositeAlarmSlot` through the object's driver). */
  readonly syncAlarmSlot: () => void
  /** How far ahead a running job is leased, and so how long after a failure it comes back. */
  readonly backoffMs: number
  /** How many due jobs a pass runs at a time, in order of due time then name. */
  readonly concurrency: number
  readonly logger: HeraLogger
  readonly logFields: Readonly<Record<string, unknown>>
}

/**
 * Runs jobs: the due ones of an alarm pass, and one named job at once (`runNow`). Semantics:
 *  - A run leases its rows (`due_at = live now + backoff`, `gen = LEASED`) before the handler, so a
 *    handler that fails, or an object that stops mid-job, brings them back after the backoff.
 *  - A `schedule` landing while a handler awaits bumps `gen` off `LEASED`; the answer is then merged
 *    (earlier wins) instead of replacing it. A row `cancel` deleted mid-run stays deleted.
 *  - A row with a cron settles at the earlier of the answer and its own next tick, so it re-arms itself.
 *  - The due keys of a job are leased together when their run starts and share one handler call, one
 *    answer and one failure. A job's own row is a run of its own.
 *  - A failing handler never escapes the pass; a storage failure does, to the alarm's recovery arm.
 *    Jobs already running beside it finish and settle first; no further job starts.
 *  - A purge (`deleteAll`) during a handler ends the run with nothing written.
 *  - A job's own row never has two runs at once in an instance: `runNow` refuses while one is
 *    running, and a pass that meets a `runNow` past its lease puts the row off by a backoff.
 */
export function createJobRunner<Self>(deps: JobRunnerDeps<Self>): {
  readonly runDueJobs: (nowMs: number) => Effect.Effect<void, HeraSqlError, never>
  readonly runNow: (name: string) => Effect.Effect<void, HeraJobError | HeraSqlError, never>
} {
  const sql = deps.storage.sql
  /** The jobs whose own row a handler is running for. */
  const running = new Set<string>()

  const handlerOf = (name: string): HeraJobHandler<Self> | undefined =>
    Object.hasOwn(deps.registry, name) ? deps.registry[name] : undefined

  const leaseUntil = (): number => deps.now() + deps.backoffMs

  const storageStep = <A>(operation: string, thunk: () => A): Effect.Effect<A, HeraSqlError> =>
    Effect.try({ try: thunk, catch: wrapSqlError(operation, "Job storage operation failed") })

  const settle = (ref: JobRef, answer: number | null, nowMs: number): void => {
    const row = readJob(sql, ref)
    if (row === null) {
      return
    }
    if (row.gen === LEASED_GENERATION) {
      const times = [answer, nextStoredCronAt(row.cron, nowMs)].filter((at): at is number => at !== null)
      if (times.length === 0) {
        deleteJob(sql, ref)
      } else {
        setJobDueAt(sql, ref, Math.min(...times))
      }
    } else if (answer !== null) {
      lowerJobDueAt(sql, ref, answer)
    }
  }

  /** A failed job is due a full backoff after it failed; a `schedule` or `cancel` that landed mid-run stands. */
  const backOff = (ref: JobRef): void => {
    if (readJob(sql, ref)?.gen === LEASED_GENERATION) {
      setJobDueAt(sql, ref, leaseUntil())
    }
  }

  /** One handler call over rows already leased, settled or backed off; answers whether it succeeded. */
  const runLeased = (
    handler: HeraJobHandler<Self>,
    name: string,
    keys: ReadonlyArray<string> | null,
    nowMs: number
  ): Effect.Effect<boolean, HeraSqlError, never> =>
    Effect.gen(function* () {
      const refs: ReadonlyArray<JobRef> = keys === null ? [{ name, key: null }] : keys.map((key) => ({ name, key }))
      const exit = yield* Effect.exit(
        Effect.try({ try: () => handler(nowMs, deps.self(), keys ?? []), catch: (err) => err }).pipe(
          Effect.flatMap((res) => liftCallbackResult(res)),
          Effect.flatMap((next) =>
            next === null || Number.isFinite(next)
              ? Effect.succeed(next)
              : Effect.fail(new RangeError("the job answered a time that is not finite"))
          )
        )
      )
      if (!deps.isInitialized()) {
        return exit._tag === "Success"
      }
      if (exit._tag === "Failure") {
        yield* storageStep("jobs.backoff", () => refs.forEach(backOff))
        yield* deps.logger.error("hera.jobs.failed", {
          ...deps.logFields,
          job: name,
          ...(keys === null ? {} : { keys: keys.length }),
          reason: summarizeRedactedReason(Cause.squash(exit.cause), "Job handler failed"),
        })
        return false
      }
      yield* storageStep("jobs.settle", () => refs.forEach((ref) => settle(ref, exit.value, nowMs)))
      return true
    })

  const release = (name: string) => () => Effect.sync(() => void running.delete(name))

  const runNamed = (name: string, nowMs: number): Effect.Effect<void, HeraSqlError, never> =>
    Effect.gen(function* () {
      const handler = handlerOf(name)
      if (handler === undefined) {
        yield* deps.logger.error("hera.jobs.unknown", { ...deps.logFields, job: name })
        return yield* storageStep("jobs.run", () => deleteJob(sql, { name, key: null }))
      }
      yield* Effect.acquireUseRelease(
        storageStep("jobs.lease", () => {
          if (running.has(name)) {
            setJobDueAt(sql, { name, key: null }, leaseUntil())
            return false
          }
          leaseJob(sql, name, leaseUntil())
          running.add(name)
          return true
        }),
        (leased) => (leased ? runLeased(handler, name, null, nowMs) : Effect.succeed(true)),
        (leased) => (leased ? release(name)() : Effect.void)
      )
    })

  const runKeys = (name: string, nowMs: number): Effect.Effect<void, HeraSqlError, never> =>
    Effect.gen(function* () {
      const handler = handlerOf(name)
      const keys = yield* storageStep("jobs.lease", () => leaseDueKeys(sql, name, nowMs, leaseUntil()))
      if (keys.length === 0) {
        return
      }
      if (handler === undefined) {
        yield* deps.logger.error("hera.jobs.unknown", { ...deps.logFields, job: name, keys: keys.length })
        return yield* storageStep("jobs.run", () => keys.forEach((key) => deleteJob(sql, { name, key })))
      }
      yield* runLeased(handler, name, keys, nowMs)
    })

  const runDueJobs = (nowMs: number): Effect.Effect<void, HeraSqlError, never> =>
    Effect.gen(function* () {
      if (!deps.isInitialized()) {
        return
      }
      const due = yield* storageStep("jobs.run", () => readDueJobs(sql, nowMs))
      yield* runDueRows({ ...deps, due, run: ({ name, keyed }) => (keyed ? runKeys(name, nowMs) : runNamed(name, nowMs)) })
    })

  const refuse = (job: string, reason: string) => new HeraJobError({ operation: "jobs.runNow", job, reason })

  const runNow = (name: string): Effect.Effect<void, HeraJobError | HeraSqlError, never> =>
    Effect.gen(function* () {
      const handler = handlerOf(name)
      if (handler === undefined) {
        return yield* Effect.fail(refuse(name, "No handler is registered for this job name"))
      }
      const succeeded = yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (running.has(name)) {
            return Effect.fail(refuse(name, "The job is already running"))
          }
          running.add(name)
          return Effect.void
        }),
        () =>
          Effect.gen(function* () {
            const nowMs = deps.now()
            yield* storageStep("jobs.lease", () => {
              deps.ensureStorage()
              leaseJobOrInsert(sql, name, leaseUntil())
              deps.syncAlarmSlot()
            })
            const ok = yield* runLeased(handler, name, null, nowMs)
            if (deps.isInitialized()) {
              yield* storageStep("jobs.settle", deps.syncAlarmSlot)
            }
            return ok
          }),
        release(name)
      )
      if (!succeeded) {
        return yield* Effect.fail(refuse(name, "The job's handler failed"))
      }
    })

  return { runDueJobs, runNow }
}
