import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import {
  createHeraLogger,
  Hera,
  HeraLoggerService,
  type HeraRouter,
  type LogEntry,
} from "../src/index"
import { makeTestCtx, makeTestTenantCtx, SAMPLE_IDS } from "../src/testing/index"

function specLogger(lines: Array<LogEntry>) {
  return createHeraLogger({
    service: "relay",
    orgId: "org_bound_by_logger",
    requestId: "req_bound_by_logger",
    fields: { product: "relay" },
    secretShapes: [/zz_[a-z]+/],
    sink: (_line, entry) => void lines.push(entry),
  })
}

const logOnce = Effect.gen(function* () {
  yield* (yield* HeraLoggerService).info("relay.handled", { note: "saw zz_secret" })
  return new Response("ok")
})

describe("a logger in a route's invoke layer", () => {
  // admits: integration: the route ctx layer shadowing the invoke logger (sink, fields and redaction lost); layer order is a runtime value
  it("writes a publicRoute's lines under the request id", async () => {
    const lines: Array<LogEntry> = []
    const route = Hera.publicRoute({ name: "Relay.pub", service: "relay", handler: () => logOnce })

    const res = await route.handle(new Request("https://relay.test/x"), {
      layer: specLogger(lines).layer,
      heraCtx: makeTestCtx({ requestId: SAMPLE_IDS.requestId }),
    })

    expect(res.status).toBe(200)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      msg: "relay.handled",
      product: "relay",
      note: "saw [REDACTED]",
      request_id: SAMPLE_IDS.requestId,
    })
  })

  // admits: integration: same shadowing on the tenant ctx layer, and the tenant's org must win over the logger's own
  it("writes an authedRoute's lines under the tenant's org", async () => {
    const lines: Array<LogEntry> = []
    const route = Hera.authedRoute({
      name: "Relay.authed",
      service: "relay",
      resolveAuth: (_request, base) => ({
        ...makeTestTenantCtx({ service: "relay" }),
        requestId: base.requestId,
      }),
      handler: () => logOnce,
    })

    const res = await route.handle(new Request("https://relay.test/x"), {
      layer: specLogger(lines).layer,
      heraCtx: makeTestCtx({ requestId: SAMPLE_IDS.requestId }),
    })

    expect(res.status).toBe(200)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      product: "relay",
      note: "saw [REDACTED]",
      org_id: SAMPLE_IDS.orgId,
      request_id: SAMPLE_IDS.requestId,
    })
  })

  // admits: integration: the router form dropped spec.layer's logger before the routes ran
  it("reaches a router served by httpRpcMethod through spec.layer", async () => {
    const lines: Array<LogEntry> = []
    // `httpRpcMethod` takes a `HeraRouter<never>`; a route reading HeraLoggerService is typed with it.
    const router = Hera.router([
      Hera.publicRoute({ method: "GET", path: "/x", service: "relay", handler: () => logOnce }),
    ]) as unknown as HeraRouter<never>
    const handle = Hera.httpRpcMethod("handle", {
      service: "relay",
      router,
      layer: specLogger(lines).layer,
    })

    const wire = await handle(new Request("https://relay.test/x"), { requestId: SAMPLE_IDS.requestId })

    expect(wire.ok).toBe(true)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      product: "relay",
      note: "saw [REDACTED]",
      request_id: SAMPLE_IDS.requestId,
    })
  })
})
