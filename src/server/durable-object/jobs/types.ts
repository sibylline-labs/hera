import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraError } from "../../../core/errors/index.js"
import type { HeraSqlError, SyncEffect } from "../types.js"

/** Typed error for a job request no handler can run: an unregistered name, a bad cron, a non-finite time. */
export const HeraJobError = HeraError.define("HeraJobError", {
  code: "internal_error",
  publicMessage: "Durable Object job request is invalid",
  fields: { operation: Schema.String, job: Schema.String, reason: Schema.String },
})
export type HeraJobError = InstanceType<typeof HeraJobError>

/**
 * One named job: given `nowMs`, the object and the keys that are due (`[]` when the job's own row
 * runs), it does its work and answers the next time it is due, or `null` when it is done. The answer
 * holds for every key of the run. A failure is a failed attempt, retried after `alarmErrorBackoffMs`
 * with every key of the run.
 */
export type HeraJobHandler<Self = any> = (
  nowMs: number,
  self: Self,
  keys: ReadonlyArray<string>
) =>
  | Effect.Effect<number | null, unknown, never>
  | Promise<number | null>
  | number
  | null

/** The jobs a Durable Object class runs, declared as `static jobs = { ... }`. */
export type HeraJobRegistry<Self = any> = Readonly<Record<string, HeraJobHandler<Self>>>

/** The job names a class registers: `HeraJobScheduler<HeraJobNames<typeof MyDO>>`. */
export type HeraJobNames<Class> = Class extends { readonly jobs: infer R }
  ? Extract<keyof R, string>
  : string

/** `when` is epoch milliseconds, or a 5/6-field cron expression evaluated in UTC. */
export type HeraJobWhen = number | string

/** One key of a job (`jobs.rows(name)`): when it is next due, and the cron that re-arms it. */
export interface HeraJobKeyRow {
  readonly key: string
  readonly dueAt: number
  readonly cron: string | null
}

/**
 * `this.jobs` on a Hera Durable Object: named jobs in `_hera_jobs`, and rows under a job name, one
 * per key, in `_hera_job_keys`. They share the object's one composite alarm. Every write is a
 * `SyncEffect`, so it composes inside `db.transactSync`.
 */
export interface HeraJobScheduler<Name extends string = string> {
  /** Due at the earlier of the stored time and `when`; a cron also re-arms after every run. */
  schedule(name: Name, when: HeraJobWhen): SyncEffect<void, HeraJobError | HeraSqlError>
  /** The same for one key of the job, which has its own time and cron. */
  schedule(name: Name, key: string, when: HeraJobWhen): SyncEffect<void, HeraJobError | HeraSqlError>
  /** Writes only a job that holds no row, so a waiting or backed-off job keeps its time. */
  ensure(name: Name, when: HeraJobWhen): SyncEffect<void, HeraJobError | HeraSqlError>
  ensure(name: Name, key: string, when: HeraJobWhen): SyncEffect<void, HeraJobError | HeraSqlError>
  /**
   * Moves the domain-alarm slot (`scheduleDomainAlarm`) onto this job: due at the earlier of the
   * slot and any stored time, and the slot cleared, in one transaction. With no slot it
   * writes nothing, and never initialises an empty object.
   */
  adoptDomainAlarm(name: Name): SyncEffect<void, HeraJobError | HeraSqlError>
  /** Drops the job's own row, and no key's; it does not run until scheduled again. */
  cancel(name: Name): SyncEffect<void, HeraSqlError>
  /** Drops one key's row. */
  cancel(name: Name, key: string): SyncEffect<void, HeraSqlError>
  /** The due time of the job's own row, or of one key's; `null` when there is no such row. */
  nextAt(name: Name): number | null
  nextAt(name: Name, key: string): number | null
  /** The job's keys, in order of due time then key. */
  rows(name: Name): ReadonlyArray<HeraJobKeyRow>
  /** The earliest due time of any job or key, or `null`. */
  earliestAt(): number | null
  /**
   * Runs the job's handler once, now, as the alarm would: leased, logged and settled, so a cron keeps
   * its next tick. Fails with `HeraJobError` for an unregistered name, a job that is already running
   * and a handler that failed (which is also retried after the backoff). It checks no caller: the
   * door that exposes it decides who may.
   */
  runNow(name: Name): Effect.Effect<void, HeraJobError | HeraSqlError>
}
