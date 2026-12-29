import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { type BeforePurgeResult, Hera } from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const Base = Hera.TenantDurableObject.configure({
  service: "purge-hook",
  migrations: [{ version: 1, name: "001_items", sql: "CREATE TABLE items (id TEXT NOT NULL PRIMARY KEY)" }],
})

class HookDO extends Base {
  after: () => BeforePurgeResult = () => undefined
  protected override afterPurge(): BeforePurgeResult {
    return this.after()
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const insert = (object: HookDO) =>
  Effect.runPromiseExit(object.db.transactSync((tx) => tx.exec("INSERT INTO items (id) VALUES ('a')")))

async function seeded() {
  const harness = makeTestDurableObjectState()
  const lines: Array<string> = []
  const object = new HookDO(harness.state, {}, { sink: (line) => void lines.push(line) })
  expect((await insert(object))._tag).toBe("Success")
  const tables = () =>
    harness.sqliteDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().length
  const hookLines = () => lines.filter((line) => line.includes("hera.purge.after_purge_failed"))
  return { harness, object, tables, hookLines }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("afterPurge", () => {
  // admits: integration: a hook that runs while the storage still stands, is cut off by the reset, or writes a table back
  it("runs once the storage is gone, refuses writes, and holds the reset until it settles", async () => {
    const { harness, object, tables, hookLines } = await seeded()
    const seen: Array<unknown> = []
    object.after = async () => {
      seen.push(tables(), (await insert(object))._tag)
      await flush()
      seen.push(harness.abortCalls.length)
    }
    // The second caller joins during the hook, so neither hears "done" before the hook has run.
    await Promise.all([object.purgeStorage(), object.purgeStorage()])
    expect(seen).toEqual([0, "Failure", 0])
    await flush()
    expect(harness.abortCalls).toEqual(["hera.purge"])
    expect(tables()).toBe(0)
    expect(hookLines()).toEqual([])
  })

  // admits: algorithmic: a failing hook that rejects the caller, skips the reset or logs its raw text
  it.each<[string, () => BeforePurgeResult]>([
    ["throws", () => { throw new Error("ledger secret") }],
    ["rejects", () => Promise.reject(new Error("ledger secret"))],
    ["fails", () => Effect.fail(new Error("ledger secret"))],
  ])("still resolves and resets when the hook %s", async (_name, after) => {
    const { harness, object, tables, hookLines } = await seeded()
    object.after = after
    await expect(object.purgeStorage()).resolves.toBeUndefined()
    await flush()
    expect(harness.abortCalls).toEqual(["hera.purge"])
    expect(tables()).toBe(0)
    expect(hookLines()).toHaveLength(1)
    expect(hookLines()[0]).toContain('"failed"')
    expect(hookLines()[0]).not.toContain("ledger secret")
  })

  // admits: algorithmic: a hook that never settles, uninterruptible included, holding the reset for ever
  it.each<[string, () => BeforePurgeResult]>([
    ["promise", () => new Promise<void>(() => undefined)],
    ["uninterruptible Effect", () => Effect.uninterruptible(Effect.never)],
  ])("resets after 10 s when the hook's %s never settles", async (_name, after) => {
    const { harness, object, tables, hookLines } = await seeded()
    object.after = after
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const purge = object.purgeStorage()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(harness.abortCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(2)
    await expect(purge).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.abortCalls).toEqual(["hera.purge"])
    expect(tables()).toBe(0)
    expect(hookLines()).toHaveLength(1)
    expect(hookLines()[0]).toContain('"timeout"')
  })

  // admits: algorithmic: a failed delete reported as a purge by the hook, or by a retry that deletes nothing
  it("does not run after a failed delete, and the retry on the next instance empties the object", async () => {
    const { harness, object, tables } = await seeded()
    const calls: Array<string> = []
    object.after = () => void calls.push("old")
    const storage = harness.state.storage as { deleteAll: () => Promise<void> }
    const deleteAll = storage.deleteAll
    storage.deleteAll = () => Promise.reject(new Error("disk"))

    await expect(object.purgeStorage()).rejects.toThrow("disk")
    storage.deleteAll = deleteAll
    await expect(object.purgeStorage()).rejects.toThrow("disk")
    expect(tables()).toBeGreaterThan(0)
    await flush()
    expect(harness.abortCalls).toEqual(["hera.purge"])

    const next = new HookDO(harness.state, {})
    next.after = () => void calls.push("next")
    await next.purgeStorage()
    expect(tables()).toBe(0)
    expect(calls).toEqual(["next"])
  })
})
