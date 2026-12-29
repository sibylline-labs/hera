import type { Lifecycle } from "agents/lifecycle"
import type { AlarmDriver } from "../../durable-object/alarm-driver.js"
import { hasSqlTable } from "../../durable-object/sql/storage-adapter.js"

/** The one Lifecycle host job Hera's composite pass runs as. */
export const HERA_COMPOSITE_JOB = "hera:composite"

const LIFECYCLE_JOBS_TABLE = "cf_agents_jobs"

/**
 * An `AlarmDriver` over a Lifecycle host job: Lifecycle owns the platform alarm, and Hera owns one
 * job whose dispatch runs `runCompositePass()`. The shape `test/workerd/lifecycle-host-job.test.ts`
 * proved on workerd. `lifecycle` is read only when `cf_agents_jobs` already exists (on `get` / `clear`)
 * or when arming a new job on an unsealed host, so empty reads/clears never force a lazy install or
 * touch a dropped table.
 */
export class LifecycleAlarmDriver implements AlarmDriver {
  constructor(
    private readonly sql: SqlStorage,
    private readonly lifecycle: () => Lifecycle,
    private readonly isSealed: () => boolean = () => false
  ) {}

  readonly set = async (atMs: number): Promise<void> => {
    if (this.isSealed()) return
    await this.lifecycle().jobs.push({ id: HERA_COMPOSITE_JOB, fn: HERA_COMPOSITE_JOB, time: atMs })
  }

  readonly get = async (): Promise<number | null> => {
    if (this.isSealed() || !hasSqlTable(this.sql, LIFECYCLE_JOBS_TABLE)) return null
    return this.lifecycle().jobs.get(HERA_COMPOSITE_JOB)?.time ?? null
  }

  readonly clear = async (): Promise<void> => {
    if (!hasSqlTable(this.sql, LIFECYCLE_JOBS_TABLE)) return
    await this.lifecycle().jobs.cancel(HERA_COMPOSITE_JOB)
  }
}
