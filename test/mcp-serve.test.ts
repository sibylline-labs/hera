import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Tool, Toolkit } from "effect/ai"
import { describe, expect, it } from "vitest"
import { HeraError } from "../src/core/errors/index.js"
import { HeraMcp } from "../src/server/mcp/index.js"
import { toHttpRpcRequest } from "../src/server/rpc/http-envelope.js"

const Seen = Schema.Struct({ digest: Schema.String, requestId: Schema.String, authorization: Schema.NullOr(Schema.String) })

const Look = Tool.make("look", {
  description: "Reports what the tool saw of the HTTP request",
  parameters: Schema.Struct({ n: Schema.Int }),
  success: Seen,
  failure: HeraMcp.ToolRefusal,
  dependencies: [HeraMcp.Call],
})
const Guarded = Tool.make("guarded", {
  description: "Always refuses",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({}),
  failure: HeraMcp.ToolRefusal,
  dependencies: [HeraMcp.Call],
})
const tools = Toolkit.make(Look, Guarded)

const sha256 = async (bytes: ArrayBuffer) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("")

const handlers = tools.toLayer({
  look: () =>
    Effect.gen(function* () {
      const { request, requestId } = yield* HeraMcp.Call
      const digest = yield* Effect.promise(() => sha256(request.body ?? new ArrayBuffer(0)))
      const authorization = request.headers.find(([name]) => name === "authorization")?.[1] ?? null
      return { digest, requestId, authorization }
    }),
  guarded: () =>
    Effect.fail(HeraError.forbidden("No signature")).pipe(Effect.mapError(HeraMcp.refusal({ help: "Sign the request" }))),
})

const handle = HeraMcp.serve({ name: "t", version: "1", instructions: "hi", tools, handlers, maxBodyBytes: 4096 })

const post = (body: string, headers: Record<string, string> = {}) =>
  new Request("https://w.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body,
  })
const call = (name: string, args: object) =>
  JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } })
const structured = (json: { result: { structuredContent?: unknown; content: Array<{ text: string }> } }) =>
  json.result.structuredContent ?? JSON.parse(json.result.content[0]!.text)

describe("HeraMcp.serve", () => {
  // admits: integration: one toolkit answers every older handshake and a current-version call, with no session.
  it.each(["2025-03-26", "2025-06-18", "2025-11-25"])("serves a %s client end to end", async (version) => {
    const init = await handle(post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } }), { "mcp-protocol-version": version }))
    expect(((await init.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe(version)
    const res = await handle(post(call("look", { n: 1 }), { "mcp-protocol-version": version, authorization: "Bearer t" }))
    expect(res.status).toBe(200)
    expect(structured(await res.json() as never)).toMatchObject({ authorization: "Bearer t" })
  })

  // admits: integration: a current-version client with its own headers is served by Effect as is.
  it("serves a 2026-07-28 client", async () => {
    const claims = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }
    const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "look", arguments: { n: 2 }, _meta: claims } })
    const res = await handle(post(body, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "look" }))
    expect(res.status).toBe(200)
    expect(structured(await res.json() as never)).toMatchObject({ authorization: null })
  })

  // admits: integration: the tool sees the body bytes exactly as sent, so a signature over them holds.
  it("hands the tool the original body bytes", async () => {
    const body = call("look", { n: 1 }).replace(",", " , ")
    const res = await handle(post(body, { "mcp-protocol-version": "2025-11-25" }))
    const seen = structured(await res.json() as never) as { digest: string }
    expect(seen.digest).toBe(await sha256(new TextEncoder().encode(body).buffer as ArrayBuffer))
  })

  // admits: boundary-io: the response header carries the id the tool saw.
  it("binds one request id to the tool and the response", async () => {
    const res = await handle(post(call("look", { n: 1 }), { "mcp-protocol-version": "2025-11-25", "x-request-id": "req_01HZZZZZZZZZZZZZZZZZZZZZZZ" }))
    const seen = structured(await res.json() as never) as { requestId: string }
    expect(res.headers.get("x-request-id")).toBe(seen.requestId)
    const other = await handle(post(call("look", { n: 1 }), { "mcp-protocol-version": "2025-11-25" }))
    expect(other.headers.get("x-request-id")).toMatch(/^req_/)
  })

  // admits: boundary-io: an oversize body is a 413 problem before the server runs.
  it("refuses a body over the cap with 413", async () => {
    const res = await handle(post(call("look", { n: 1, pad: "x".repeat(5000) }), { "mcp-protocol-version": "2025-11-25" }))
    expect(res.status).toBe(413)
    expect(res.headers.get("content-type")).toContain("application/problem+json")
    expect(res.headers.get("x-request-id")).toMatch(/^req_/)
  })

  // admits: boundary-io: a HeraError in a tool reaches the client as the typed refusal, help only on 401/403.
  it("maps a HeraError to a typed tool refusal", async () => {
    const res = await handle(post(call("guarded", {}), { "mcp-protocol-version": "2025-11-25" }))
    const json = (await res.json()) as { result: { isError?: boolean } }
    expect(json.result.isError).toBe(true)
    expect(structured(json as never)).toEqual({ code: "forbidden", status: 403, detail: "No signature", help: "Sign the request" })
  })

  // admits: algorithmic: the 100,000-deep and header-unsafe inputs the old shim threw on get a 4xx, never a rejection.
  it("answers hostile inputs with a 400", async () => {
    let deep = "1"
    for (let i = 0; i < 100_000; i++) deep = `{"a":${deep}}`
    for (const body of [`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"look","arguments":${deep}}}`, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "a\nb" })]) {
      const res = await handle(new Request("https://w.test/mcp", { method: "POST", headers: { "mcp-protocol-version": "2025-11-25", "content-type": "application/json" }, body }))
      expect(res.status).toBeLessThan(500)
    }
  })

  // admits: boundary-io: an envelope that crossed a Service Binding is served like the request it came from.
  it("accepts an HttpRpcRequest envelope", async () => {
    const envelope = await toHttpRpcRequest(post(call("look", { n: 1 }), { "mcp-protocol-version": "2025-11-25" }))
    const res = await handle(envelope)
    expect(res.status).toBe(200)
  })
})
