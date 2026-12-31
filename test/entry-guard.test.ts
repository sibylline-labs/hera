import { expect, test } from "vitest"
import { createHeraLogger, Hera, HeraBoundaryDefect, type LogEntry } from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"
import { GITLEAKS_FIXTURES } from "./fixtures/gitleaks-secrets.js"
import { makeTelemetryHarness } from "./telemetry-helpers.js"

const SECRET = GITLEAKS_FIXTURES["github-pat"]!

// admits: integration: a line the door's invocation does not export, or one defect logged by both boundaries
test("a defect inside a door exports with the door, once", async () => {
  const h = makeTelemetryHarness()
  const lines: Array<LogEntry> = []
  class Doored extends Hera.TenantDurableObject {
    protected override telemetry() {
      return h.telemetry
    }
    override fetch(_request: Request): Promise<Response> {
      return this.runDoor("doored.fetch", [], (within) =>
        Hera.entry<Response>({ service: this.service, entrypoint: "doored.fetch", logger: this.logger, within }, () => {
          throw new TypeError(`fetch ${SECRET}`)
        })
      )
    }
  }
  const object = new Doored(makeTestDurableObjectState().state, {}, { sink: (_line, entry) => void lines.push(entry) })
  expect((await object.fetch(new Request("https://do.test/"))).status).toBe(503)
  await h.settle()
  expect(h.logs().map((record) => record.body)).toEqual(["hera.entry.defect"])
  expect(lines).toEqual([])
  expect(JSON.stringify(h.posts)).not.toContain(SECRET)
})

// admits: algorithmic: the fallback's own raw error escaping the guard that called it
test("an onDefect that throws is sanitized and logged too", async () => {
  const lines: Array<LogEntry> = []
  const logger = createHeraLogger({ service: "svc", sink: (_line, entry) => void lines.push(entry) })
  const error = await Hera.entry(
    { service: "svc", entrypoint: "rpc.x", logger },
    () => Promise.reject(new TypeError(`first ${SECRET}`)),
    () => {
      throw new RangeError(`second ${SECRET}`)
    }
  ).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(HeraBoundaryDefect)
  expect(lines.map((line) => line.defect_name)).toEqual(["TypeError", "RangeError"])
  expect(JSON.stringify([lines, String(error)])).not.toContain(SECRET)
})

// admits: integration: workerd raises no `webSocketError` on demand; a refused close must not escape either
test("a webSocketError defect closes 1011, and a socket that refuses the close changes nothing", async () => {
  const closes: Array<readonly [number | undefined, string | undefined]> = []
  class Socketed extends Hera.TenantDurableObject {
    override webSocketError(): void {
      throw new Error(`socket ${SECRET}`)
    }
  }
  const lines: Array<LogEntry> = []
  const object = new Socketed(makeTestDurableObjectState().state, {}, { sink: (_line, entry) => void lines.push(entry) })
  const socket = { close: (code?: number, reason?: string) => {
    closes.push([code, reason])
    throw new Error("already closed")
  } } as unknown as WebSocket
  await (object.webSocketError as (ws: WebSocket, error: unknown) => void | Promise<void>)(socket, new Error("gone"))
  expect(closes).toEqual([[1011, "internal error"]])
  expect(lines.map((line) => [line.event, line.entrypoint, line.org_id])).toEqual([["hera.entry.defect", "do.webSocketError", object.orgId]])
  expect(JSON.stringify(lines)).not.toContain(SECRET)
})
