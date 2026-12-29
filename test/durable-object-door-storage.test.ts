import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, HeraSqlError } from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const options = {
  service: "grants",
  migrations: [{ version: 1, name: "001_grants", sql: "CREATE TABLE grants (id TEXT PRIMARY KEY)" }],
} as const

type Verdict = { readonly ok: true; readonly count: number } | { readonly ok: false; readonly code: "not_found" }

class Grants extends Hera.TenantDurableObject.configure(options) {
  bodies = 0
  #add(id: string): void {
    // hera-allow: raw-effect-run
    Effect.runSync(this.db.transactSync((tx) => tx.exec("INSERT INTO grants (id) VALUES (?)", [id])))
  }
  #count(): number {
    this.bodies += 1
    // hera-allow: raw-effect-run
    return Effect.runSync(this.db.transactSync((tx) => tx.query("SELECT id FROM grants"))).length
  }
  provision(id: string, refuse?: Error): Promise<void> {
    return this.runDoor("grants.provision", [], async () => {
      await Promise.resolve()
      if (refuse !== undefined) throw refuse
      this.#add(id)
    }, { creates: true })
  }
  provisionSync(id: string): void {
    this.runDoorSync("grants.provision_sync", [], () => this.#add(id), { creates: true })
  }
  read(): Promise<Verdict> {
    return this.runDoor("grants.read", [], async () => ({ ok: true, count: this.#count() }), {
      uninitialized: () => ({ ok: false, code: "not_found" }),
    })
  }
  readSync(): number | null {
    return this.runDoorSync("grants.read_sync", [], () => this.#count(), { uninitialized: () => null })
  }
  undeclared(id: string): Promise<void> {
    return this.runDoor("grants.undeclared", [], async () => this.#add(id))
  }
}

class StrictGrants extends Grants {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env, { storageCreation: "creating-doors" })
  }
}

type Harness = ReturnType<typeof makeTestDurableObjectState>
const tables = (harness: Harness): number => harness.sqliteDb.prepare("SELECT name FROM sqlite_master").all().length

describe("a non-creating door", () => {
  // admits: integration: a marked door whose body still reaches the lazy initialiser; stored state after the call
  it("answers its value on an untouched object and creates nothing, then runs its body once storage exists", async () => {
    const harness = makeTestDurableObjectState()
    const grants = new Grants(harness.state, {})
    expect(await grants.read()).toEqual({ ok: false, code: "not_found" })
    expect(grants.readSync()).toBeNull()
    expect(grants.bodies).toBe(0)
    expect(tables(harness)).toBe(0)

    await grants.undeclared("a")
    expect(await grants.read()).toEqual({ ok: true, count: 1 })
    expect(grants.readSync()).toBe(1)
  })

  // admits: integration: the purging instance, which a request can still reach before its reset
  it("answers its value on the instance that was purged", async () => {
    const harness = makeTestDurableObjectState()
    const grants = new Grants(harness.state, {})
    await grants.provision("a")
    await grants.purgeStorage()
    expect(await grants.read()).toEqual({ ok: false, code: "not_found" })
    expect(grants.readSync()).toBeNull()
    expect(tables(harness)).toBe(0)
  })
})

describe('storageCreation: "creating-doors"', () => {
  // admits: integration: an unmarked door, a job or an alarm arm creating storage; each reaches the initialiser its own way
  it("refuses every undeclared first write, and lets a creating door's through", async () => {
    const harness = makeTestDurableObjectState()
    const grants = new StrictGrants(harness.state, {})
    const refused = await grants.undeclared("a").catch((error: unknown) => error)
    expect(HeraSqlError.is(refused)).toBe(true)
    // hera-allow: raw-effect-run
    expect(Effect.runSyncExit(grants.scheduleDomainAlarm(1))._tag).toBe("Failure")
    // hera-allow: raw-effect-run
    expect(Effect.runSyncExit(grants.db.exec("INSERT INTO grants (id) VALUES ('a')"))._tag).toBe("Failure")
    expect(tables(harness)).toBe(0)

    await grants.provision("a")
    await grants.undeclared("b")
    expect(await grants.read()).toEqual({ ok: true, count: 2 })
  })

  // admits: integration: a mark that outlives its door would let the next undeclared write create storage
  it("ends the mark when a creating door settles or throws", async () => {
    const harness = makeTestDurableObjectState()
    const grants = new StrictGrants(harness.state, {})
    const own = new Error("refused")
    expect(await grants.provision("a", own).catch((error: unknown) => error)).toBe(own)
    await expect(grants.undeclared("a")).rejects.toThrow()
    expect(tables(harness)).toBe(0)

    grants.provisionSync("a")
    await harness.state.storage.deleteAll()
    await expect(grants.undeclared("a")).rejects.toThrow()
    expect(tables(harness)).toBe(0)
  })
})
