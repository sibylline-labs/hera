import type * as Effect from "effect/Effect"
import { clearDomainAlarmMeta, readDomainAlarmAt } from "../outbox/store.js"
import { wrapSqlError } from "../sql/storage-adapter.js"
import { SyncTx } from "../sql/sync-tx.js"
import { HeraSqlError, type SyncEffect } from "../types.js"
import { nextCronAt, parseCron } from "./cron.js"
import { createJobRunner, type JobRunnerDeps } from "./runner.js"
import {
  deleteJob,
  insertJobIfAbsent,
  type JobRef,
  readEarliestJobAt,
  readJob,
  readJobKeys,
  upsertJobEarliest,
} from "./store.js"
import { HeraJobError, type HeraJobScheduler, type HeraJobWhen } from "./types.js"

/** What `schedule` and `ensure` take after the job name. */
type JobWriteArgs = readonly [when: HeraJobWhen] | readonly [key: string, when: HeraJobWhen]

/**
 * Named jobs on the composite alarm: the writes and reads of `this.jobs` (`runner.ts` runs them).
 * Semantics:
 *  - `schedule` never moves a row later; `ensure` never moves it at all. A job that wants a later
 *    time answers it from its handler.
 *  - `adoptDomainAlarm` moves the domain slot onto a job like `schedule` (earlier wins) and clears
 *    it in the same transaction; with no slot it writes nothing.
 */
export function createJobScheduler<Self>(deps: JobRunnerDeps<Self>): {
  readonly scheduler: HeraJobScheduler<string>
  readonly runDueJobs: (nowMs: number) => Effect.Effect<void, HeraSqlError, never>
} {
  const sql = deps.storage.sql
  const runner = createJobRunner(deps)

  const requireHandler = (operation: string, name: string): void => {
    if (!Object.hasOwn(deps.registry, name)) {
      throw new HeraJobError({ operation, job: name, reason: "No handler is registered for this job name" })
    }
  }

  const resolve = (operation: string, name: string, args: JobWriteArgs) => {
    requireHandler(operation, name)
    const [key, when] = args.length === 2 ? args : [null, args[0]]
    if (key !== null && (typeof key !== "string" || key.trim().length === 0)) {
      throw new HeraJobError({ operation, job: name, reason: "A job key must be a non-empty string" })
    }
    const ref: JobRef = { name, key }
    if (typeof when === "string") {
      const cron = parseCron(when)
      if (cron === undefined) {
        throw new HeraJobError({ operation, job: name, reason: "Not a valid cron expression" })
      }
      return { ref, dueAt: nextCronAt(cron, deps.now()), cron: when }
    }
    if (!Number.isFinite(when)) {
      throw new HeraJobError({ operation, job: name, reason: "Job time must be a finite number" })
    }
    return { ref, dueAt: Math.round(when), cron: null }
  }

  const write = (
    operation: "jobs.schedule" | "jobs.ensure",
    name: string,
    args: JobWriteArgs,
    apply: (sql: SqlStorage, ref: JobRef, dueAt: number, cron: string | null) => void
  ): SyncEffect<void, HeraJobError | HeraSqlError> =>
    SyncTx.try({
      try: () => {
        const { ref, dueAt, cron } = resolve(operation, name, args)
        deps.ensureStorage()
        apply(sql, ref, dueAt, cron)
        deps.syncAlarmSlot()
      },
      catch: (err) =>
        HeraJobError.is(err) ? err : wrapSqlError(operation, "Failed to write job")(err),
    })

  const scheduler: HeraJobScheduler<string> = {
    schedule: (name: string, ...args: JobWriteArgs) => write("jobs.schedule", name, args, upsertJobEarliest),
    ensure: (name: string, ...args: JobWriteArgs) => write("jobs.ensure", name, args, insertJobIfAbsent),
    adoptDomainAlarm: (name) =>
      SyncTx.try({
        try: () => {
          requireHandler("jobs.adoptDomainAlarm", name)
          const slotAt = deps.isInitialized() ? readDomainAlarmAt(sql) : null
          if (slotAt === null) {
            return
          }
          upsertJobEarliest(sql, { name, key: null }, slotAt, null)
          clearDomainAlarmMeta(deps.storage)
          deps.syncAlarmSlot()
        },
        catch: (err) =>
          HeraJobError.is(err)
            ? err
            : wrapSqlError("jobs.adoptDomainAlarm", "Failed to adopt the domain alarm")(err),
      }),
    cancel: (name: string, key: string | null = null) =>
      SyncTx.try({
        try: () => {
          const ref = { name, key }
          if (deps.isInitialized() && readJob(sql, ref) !== null) {
            deleteJob(sql, ref)
          }
        },
        catch: wrapSqlError("jobs.cancel", "Failed to cancel job"),
      }),
    nextAt: (name: string, key: string | null = null) =>
      deps.isInitialized() ? (readJob(sql, { name, key })?.dueAt ?? null) : null,
    rows: (name) =>
      deps.isInitialized() ? readJobKeys(sql, name).map(({ key, dueAt, cron }) => ({ key, dueAt, cron })) : [],
    earliestAt: () => (deps.isInitialized() ? readEarliestJobAt(sql) : null),
    runNow: runner.runNow,
  }

  return { scheduler, runDueJobs: runner.runDueJobs }
}
