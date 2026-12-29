import { expect, it } from "vitest"
import { Hera } from "../src/index"
import { HeraTest } from "../src/testing/durable-object/index"

// admits: integration: a tenant harness that delivers client frames to no instance, or an abort that leaves clients connected
it("a tenant harness serves its sockets until the object is aborted", async () => {
  class EchoDO extends Hera.TenantDurableObject.configure({ service: "echo" }) {
    override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
      ws.send(`echo:${String(data)}`)
    }
  }
  const { state, harness } = HeraTest.tenantDoHarness(EchoDO)
  const { client, server } = HeraTest.socketPair()
  state.acceptWebSocket(server)
  await client.send("a")
  state.abort("reset")
  await client.send("b")
  expect(client.received).toEqual(["echo:a"])
  expect(client.closed).toEqual({ code: 1006, reason: "" })
  expect(harness.sqliteDb.prepare("SELECT name FROM sqlite_master").all()).toEqual([])
})
