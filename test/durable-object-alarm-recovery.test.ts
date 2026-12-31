import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Hera, type HeraKeyedSyncTx } from "../src/index"
import { HeraOperation } from "../src/server/durable-object/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
const BACKOFF_MS = 15_000

class RecoveryDO extends Hera.TenantDurableObject.configure({
  service: "alarm-recovery-test",
  migrations: [{ version: 1, name: "001_items", sql: "CREATE TABLE items (id TEXT PRIMARY KEY)" }],
  alarmErrorBackoffMs: BACKOFF_MS,
}) {
  static readonly operations = {
    remove: HeraOperation.define({ payload: Schema.String, result: Schema.String, run: () => "done" }),
  }
  readonly hookFires: Array<number> = []

  hostPass() {
    return this.runCompositePass()
  }

  protected override onDomainAlarm(nowMs: number) {
    this.hookFires.push(nowMs)
  }
}

async function setup() {
  const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
  const tenantDo = new RecoveryDO(harness.state, {})
  const enqueue = (id: string) =>
    tenantDo.runWithTenantCtx(
      tenantDo.db.transactWithOutbox((tx: HeraKeyedSyncTx) => tx.enqueueOperation({ id, op: "remove", payload: id }))
    )
  /** Fires the armed alarm at its time and answers the time it armed next. */
  const fire = async (): Promise<number> => {
    harness.setClock(Math.max(harness.nowMs(), harness.getScheduledAlarm() ?? harness.nowMs()))
    await tenantDo.alarm()
    return harness.getScheduledAlarm() as number
  }
  await enqueue("due")
  return { harness, tenantDo, enqueue, fire }
}

const refuse = (when: "UPDATE" | "DELETE") =>
  `CREATE TRIGGER refuse BEFORE ${when} ON _hera_operations BEGIN SELECT RAISE(ABORT, 'refused'); END`

describe("composite alarm recovery over a storage step that keeps failing", () => {
  // admits: integration: an overdue row clamps the recovery arm to now + 1, so the object spins; runtime control flow over SQL
  it("backs off on every pass while a due operation's claim fails", async () => {
    const { harness, fire } = await setup()
    harness.sqliteDb.exec(refuse("UPDATE"))

    for (let pass = 0; pass < 3; pass++) {
      const next = await fire()
      expect(next - harness.nowMs()).toBe(BACKOFF_MS)
    }
  })

  // admits: integration: the overdue row hides a row due before the backoff, which then runs late; an ordering across SQL sources
  it("still wakes on time for a row due between now and the backoff", async () => {
    const { harness, tenantDo, fire } = await setup()
    harness.sqliteDb.exec(refuse("UPDATE"))
    await Effect.runPromise(tenantDo.scheduleDomainAlarm(T0 + 5_000))
    harness.state.storage.setAlarm(T0)

    expect(await fire()).toBe(T0 + 5_000)
    expect(await fire()).toBe(T0 + 5_000 + BACKOFF_MS)
    expect(tenantDo.hookFires).toEqual([T0 + 5_000])
  })

  // admits: integration: an expired row whose delete fails hides a later attempt in the same table
  it("still wakes on time for an attempt behind an expiry delete that fails", async () => {
    const { harness, enqueue, fire } = await setup()
    await enqueue("later")
    harness.sqliteDb.exec(`UPDATE _hera_operations SET status = 'completed', expires_at = ${T0} WHERE id = 'due'`)
    harness.sqliteDb.exec(`UPDATE _hera_operations SET next_attempt_at = ${T0 + 5_000} WHERE id = 'later'`)
    harness.sqliteDb.exec(refuse("DELETE"))

    expect(await fire()).toBe(T0 + 5_000)
  })

  // admits: integration: the host-owned pass reads the overdue row again and answers now + 1 over the recovery time
  it("answers the backoff to a host that owns the alarm", async () => {
    const { harness, tenantDo } = await setup()
    harness.sqliteDb.exec(refuse("UPDATE"))

    expect(await tenantDo.hostPass()).toBe(T0 + BACKOFF_MS)
  })
})
