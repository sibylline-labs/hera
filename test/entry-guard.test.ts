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

// admits: integration: a defect an inner boundary already logged written twice, or a line without its org
test("a waitUntil rejection is logged once, with the object's org", async () => {
  const harness = makeTestDurableObjectState()
  const handed: Array<Promise<unknown>> = []
  harness.state.waitUntil = (promise) => void handed.push(promise)
  const lines: Array<LogEntry> = []
  class Plain extends Hera.TenantDurableObject {}
  const object = new Plain(harness.state, {}, { sink: (_line, entry) => void lines.push(entry) })
  const fail = () => Promise.reject(new TypeError(`background ${SECRET}`))
  object.ctx.waitUntil(fail())
  object.ctx.waitUntil(Hera.entry({ service: object.service, entrypoint: "job", logger: object.logger }, fail))
  await Promise.all(handed)
  expect(lines.map((line) => [line.event, line.entrypoint, line.org_id])).toEqual([
    ["hera.worker.wait_until_rejected", "do.waitUntil", object.orgId],
    ["hera.entry.defect", "job", object.orgId],
  ])
  expect(JSON.stringify(lines)).not.toContain(SECRET)
})

// admits: integration: an awaiter handed the sanitized error or no value, or a defect an inner boundary logged written twice
test("a blockConcurrencyWhile rejection is logged once, and the awaiter reads its own error", async () => {
  const harness = makeTestDurableObjectState()
  const runtime: Array<unknown> = []
  harness.state.blockConcurrencyWhile = (callback) =>
    callback().catch((error: unknown) => {
      runtime.push(error)
      throw error
    })
  const lines: Array<LogEntry> = []
  class Plain extends Hera.TenantDurableObject {}
  const object = new Plain(harness.state, {}, { sink: (_line, entry) => void lines.push(entry) })
  const defect = new TypeError(`blocked ${SECRET}`)
  const read = (callback: () => Promise<unknown>) => object.ctx.blockConcurrencyWhile(callback).catch((error: unknown) => error)
  expect(await read(async () => "value")).toBe("value")
  expect(await read(() => Promise.reject(defect))).toBe(defect)
  await read(() => Hera.entry({ service: object.service, entrypoint: "job", logger: object.logger }, () => Promise.reject(defect)))
  expect(runtime).toEqual([expect.any(HeraBoundaryDefect), expect.any(HeraBoundaryDefect)])
  expect(lines.map((line) => [line.event, line.entrypoint, line.org_id])).toEqual([
    ["hera.entry.defect", "do.blockConcurrencyWhile", object.orgId],
    ["hera.entry.defect", "job", object.orgId],
  ])
  expect(JSON.stringify([lines, runtime.map(String)])).not.toContain(SECRET)
})
