import { hasSqlTable } from "../sql/storage-adapter.js"

export const HERA_JOBS_TABLE = "_hera_jobs"
export const HERA_JOB_KEYS_TABLE = "_hera_job_keys"

/**
 * The generation of a row a run holds: below the `1` a new row starts at, and no write sets it, so
 * a `schedule` that lands while the job runs is told apart from the lease.
 */
export const LEASED_GENERATION = -1

/** A job's own row, and the rows of its keys. */
export const HERA_JOBS_DDL = [
  `CREATE TABLE IF NOT EXISTS ${HERA_JOBS_TABLE} (
    name TEXT NOT NULL PRIMARY KEY,
    due_at INTEGER NOT NULL,
    gen INTEGER NOT NULL,
    cron TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS ${HERA_JOB_KEYS_TABLE} (
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    gen INTEGER NOT NULL,
    cron TEXT,
    PRIMARY KEY (name, key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hera_job_keys_due ON ${HERA_JOB_KEYS_TABLE} (due_at)`,
] as const

/** Which row: the job's own (`key: null`), or one of its keys. */
export interface JobRef {
  readonly name: string
  readonly key: string | null
}

export interface JobRow {
  readonly dueAt: number
  readonly gen: number
  readonly cron: string | null
}

/** One handler call a pass owes: a job's own row, or every due key of the job. */
export interface DueJob {
  readonly name: string
  readonly keyed: boolean
}

function rows(sql: SqlStorage, query: string, ...params: ReadonlyArray<unknown>) {
  return sql.exec(query, ...params).toArray() as Array<Record<string, unknown>>
}

function toJobRow(row: Record<string, unknown>): JobRow {
  return {
    dueAt: Number(row.due_at),
    gen: Number(row.gen),
    cron: row.cron === null || row.cron === undefined ? null : String(row.cron),
  }
}

function target({ name, key }: JobRef) {
  return key === null
    ? { table: HERA_JOBS_TABLE, columns: "name", slots: "?", match: "name = ?", id: [name] }
    : { table: HERA_JOB_KEYS_TABLE, columns: "name, key", slots: "?, ?", match: "name = ? AND key = ?", id: [name, key] }
}

export function hasJobsTable(sql: SqlStorage): boolean {
  return hasSqlTable(sql, HERA_JOBS_TABLE)
}

export function readEarliestJobAt(sql: SqlStorage): number | null {
  if (!hasJobsTable(sql)) {
    return null
  }
  const times = [HERA_JOBS_TABLE, HERA_JOB_KEYS_TABLE]
    .map((table) => rows(sql, `SELECT min(due_at) AS due_at FROM ${table}`)[0]?.due_at)
    .filter((at): at is number => typeof at === "number" && Number.isFinite(at))
  return times.length === 0 ? null : Math.min(...times)
}

export function readJob(sql: SqlStorage, ref: JobRef): JobRow | null {
  if (!hasJobsTable(sql)) {
    return null
  }
  const { table, match, id } = target(ref)
  const row = rows(sql, `SELECT due_at, gen, cron FROM ${table} WHERE ${match}`, ...id)[0]
  return row === undefined ? null : toJobRow(row)
}

/** The rows of a job's keys, in order of due time then key. */
export function readJobKeys(sql: SqlStorage, name: string): ReadonlyArray<JobRow & { readonly key: string }> {
  return rows(
    sql,
    `SELECT key, due_at, gen, cron FROM ${HERA_JOB_KEYS_TABLE} WHERE name = ? ORDER BY due_at, key`,
    name
  ).map((row) => ({ key: String(row.key), ...toJobRow(row) }))
}

/** The runs due at `nowMs`, in order of due time then name; a job's own row before its keys. */
export function readDueJobs(sql: SqlStorage, nowMs: number): ReadonlyArray<DueJob> {
  if (!hasJobsTable(sql)) {
    return []
  }
  return rows(
    sql,
    `SELECT name, due_at, 0 AS keyed FROM ${HERA_JOBS_TABLE} WHERE due_at <= ?
     UNION ALL
     SELECT name, min(due_at) AS due_at, 1 AS keyed FROM ${HERA_JOB_KEYS_TABLE} WHERE due_at <= ? GROUP BY name
     ORDER BY due_at, name, keyed`,
    nowMs,
    nowMs
  ).map((row) => ({ name: String(row.name), keyed: Number(row.keyed) === 1 }))
}

/** Stores the earlier of the row's time and `dueAt` and bumps the generation; a `null` cron keeps the row's. */
export function upsertJobEarliest(sql: SqlStorage, ref: JobRef, dueAt: number, cron: string | null): void {
  const { table, columns, slots, id } = target(ref)
  rows(
    sql,
    `INSERT INTO ${table} (${columns}, due_at, gen, cron) VALUES (${slots}, ?, 1, ?)
     ON CONFLICT(${columns}) DO UPDATE SET
       due_at = min(${table}.due_at, excluded.due_at),
       gen = ${table}.gen + 1,
       cron = coalesce(excluded.cron, ${table}.cron)`,
    ...id,
    dueAt,
    cron
  )
}

export function insertJobIfAbsent(sql: SqlStorage, ref: JobRef, dueAt: number, cron: string | null): void {
  const { table, columns, slots, id } = target(ref)
  rows(
    sql,
    `INSERT INTO ${table} (${columns}, due_at, gen, cron) VALUES (${slots}, ?, 1, ?) ON CONFLICT(${columns}) DO NOTHING`,
    ...id,
    dueAt,
    cron
  )
}

export function deleteJob(sql: SqlStorage, ref: JobRef): void {
  const { table, match, id } = target(ref)
  rows(sql, `DELETE FROM ${table} WHERE ${match}`, ...id)
}

/** Leases a due job: due again at `leaseUntil`, so a failed or interrupted run comes back after it. */
export function leaseJob(sql: SqlStorage, name: string, leaseUntil: number): void {
  rows(sql, `UPDATE ${HERA_JOBS_TABLE} SET due_at = ?, gen = ? WHERE name = ?`, leaseUntil, LEASED_GENERATION, name)
}

/** {@link leaseJob} for a run no row asked for: a job with no row gets a leased one. */
export function leaseJobOrInsert(sql: SqlStorage, name: string, leaseUntil: number): void {
  rows(
    sql,
    `INSERT INTO ${HERA_JOBS_TABLE} (name, due_at, gen, cron) VALUES (?, ?, ?, NULL)
     ON CONFLICT(name) DO UPDATE SET due_at = excluded.due_at, gen = excluded.gen`,
    name,
    leaseUntil,
    LEASED_GENERATION
  )
}

/** Leases every key of a job due at `nowMs` and answers them, in order of due time then key. */
export function leaseDueKeys(sql: SqlStorage, name: string, nowMs: number, leaseUntil: number): ReadonlyArray<string> {
  const due = rows(
    sql,
    `SELECT key FROM ${HERA_JOB_KEYS_TABLE} WHERE name = ? AND due_at <= ? ORDER BY due_at, key`,
    name,
    nowMs
  ).map((row) => String(row.key))
  rows(
    sql,
    `UPDATE ${HERA_JOB_KEYS_TABLE} SET due_at = ?, gen = ? WHERE name = ? AND due_at <= ?`,
    leaseUntil,
    LEASED_GENERATION,
    name,
    nowMs
  )
  return due
}

export function setJobDueAt(sql: SqlStorage, ref: JobRef, dueAt: number): void {
  const { table, match, id } = target(ref)
  rows(sql, `UPDATE ${table} SET due_at = ? WHERE ${match}`, dueAt, ...id)
}

export function lowerJobDueAt(sql: SqlStorage, ref: JobRef, dueAt: number): void {
  const { table, match, id } = target(ref)
  rows(sql, `UPDATE ${table} SET due_at = min(due_at, ?) WHERE ${match}`, dueAt, ...id)
}
