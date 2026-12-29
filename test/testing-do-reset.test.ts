import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { Hera } from "../src/index"
import { HeraTest } from "../src/testing/durable-object/index"

const migrations = [{ version: 1, name: "001_grants", sql: "CREATE TABLE grants (id TEXT PRIMARY KEY)" }]
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

class GrantDO extends Hera.TenantDurableObject.configure({ service: "grant", migrations }) {
  readonly live: Array<string> = []
  provision(): Promise<string> {
    return this.runWithTenantCtx(
      this.db.transactSync((tx) => tx.exec("INSERT INTO grants (id) VALUES ('a')")).pipe(
        Effect.match({ onSuccess: () => "provisioned", onFailure: () => "refused" })
      )
    )
  }
  read(): Promise<number | "not_found"> {
    return this.runDoor("read", [], () =>
      this.runWithTenantCtx(this.db.transactSync((tx) => tx.query("SELECT id FROM grants")).pipe(Effect.map((rows) => rows.length))),
      { uninitialized: () => "not_found" as const })
  }
  override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    ws.send(`${this.live.length}:${String(data)}`)
  }
}

// admits: integration: a tenant harness that keeps serving the purged object, where the platform's next call meets a new one (door-storage on workerd)
it("a tenant harness answers from a fresh object after a purge", async () => {
  const harness = HeraTest.tenantDoHarness(GrantDO)
  const old = harness.instance
  old.live.push("in memory")
  expect(await old.provision()).toBe("provisioned")

  await old.purgeStorage()
  expect(harness.instance).toBe(old)
  expect(await harness.instance.provision()).toBe("refused")
  await flush()

  expect(harness.instance).not.toBe(old)
  expect(harness.do).toBe(harness.instance)
  expect(harness.instance.live).toEqual([])
  expect(await harness.instance.read()).toBe("not_found")
  expect(await harness.instance.provision()).toBe("provisioned")
  expect(await harness.instance.read()).toBe(1)
  expect(await old.provision()).toBe("refused")

  const { client, server } = HeraTest.socketPair()
  harness.instance.live.push("next")
  harness.state.acceptWebSocket(server)
  await client.send("a")
  expect(client.received).toEqual(["1:a"])
})

// admits: integration: a test that holds its own object gets no signal that the platform would have replaced it
it("onAbort lets a test replace the object it built", async () => {
  class RunDO extends Hera.KeyedDurableObject.configure({ service: "run", migrations }) {}
  const build = () => new RunDO(harness.state, {})
  const harness = HeraTest.makeTestDurableObjectState({
    idName: "run:1",
    onAbort: (reason) => {
      reasons.push(reason)
      object = build()
    },
  })
  const reasons: Array<string | undefined> = []
  let object = build()
  const insert = () => Effect.runPromiseExit(object.db.exec("INSERT INTO grants (id) VALUES ('a')"))
  expect((await insert())._tag).toBe("Success")
  await object.purgeStorage()
  expect((await insert())._tag).toBe("Failure")
  await flush()
  expect(reasons).toEqual(["hera.purge"])
  expect((await insert())._tag).toBe("Success")
})
