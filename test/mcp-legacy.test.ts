import { describe, expect, it } from "vitest"
import { toCurrentVersion } from "../src/server/mcp/legacy.js"
import { depthWithin, routingHeaderValue } from "../src/server/mcp/message.js"
import type { HttpRpcRequest } from "../src/server/rpc/http-envelope.js"

const SERVER = { name: "t", version: "1", instructions: "use me" }

const held = (body: string, headers: Array<[string, string]> = []): HttpRpcRequest => ({
  url: "https://w.test/mcp",
  method: "POST",
  headers: [["content-type", "application/json"], ...headers],
  body: new TextEncoder().encode(body).buffer as ArrayBuffer,
})
const rpc = (method: string, params?: unknown, id: number | null = 1) =>
  JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params === undefined ? {} : { params }) })
const older = (version: string): Array<[string, string]> => [["mcp-protocol-version", version]]

describe("toCurrentVersion", () => {
  // admits: boundary-io: each older client's handshake gets its own version back, no session.
  it.each(["2025-03-26", "2025-06-18", "2025-11-25"])("answers initialize for %s", async (version) => {
    const out = toCurrentVersion(held(rpc("initialize", { protocolVersion: version })), SERVER)
    expect(out).toBeInstanceOf(Response)
    const body = (await (out as Response).json()) as { result: { protocolVersion: string; serverInfo: object; instructions: string } }
    expect(body.result.protocolVersion).toBe(version)
    expect(body.result.serverInfo).toEqual({ name: "t", version: "1" })
    expect(body.result.instructions).toBe("use me")
    expect((out as Response).headers.get("mcp-session-id")).toBeNull()
  })

  // admits: boundary-io: ping and a notification are answered without reaching the server.
  it("answers ping, and accepts a notification with 202", async () => {
    const ping = toCurrentVersion(held(rpc("ping"), older("2025-06-18")), SERVER) as Response
    expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
    const note = toCurrentVersion(held(rpc("notifications/initialized", undefined, null)), SERVER) as Response
    expect(note.status).toBe(202)
  })

  // admits: boundary-io: a call is restated with the headers and claims the current version checks.
  it("restates a tools/call as a current-version request", async () => {
    const out = toCurrentVersion(held(rpc("tools/call", { name: "echo", arguments: { a: 1 } }), older("2025-11-25")), SERVER)
    expect(out).toBeInstanceOf(Request)
    const req = out as Request
    expect(req.headers.get("mcp-protocol-version")).toBe("2026-07-28")
    expect(req.headers.get("mcp-method")).toBe("tools/call")
    expect(req.headers.get("mcp-name")).toBe("echo")
    const sent = (await req.json()) as { params: { _meta: Record<string, unknown>; arguments: object } }
    expect(sent.params.arguments).toEqual({ a: 1 })
    expect(sent.params._meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28")
  })

  // admits: boundary-io: the routing header comes from the body, never from the client's own header.
  it("ignores a client-sent mcp-name", () => {
    const out = toCurrentVersion(held(rpc("tools/call", { name: "echo" }), [...older("2025-11-25"), ["mcp-name", "other"]]), SERVER) as Request
    expect(out.headers.get("mcp-name")).toBe("echo")
  })

  // admits: boundary-io: what the server refuses itself goes through untouched, body bytes intact.
  it("passes a current-version, cross-origin or non-POST request through as sent", async () => {
    const body = rpc("tools/list")
    for (const extra of [[["mcp-protocol-version", "2026-07-28"]], [["origin", "https://evil.test"]]] as Array<Array<[string, string]>>) {
      const out = toCurrentVersion(held(body, extra), SERVER) as Request
      expect(out).toBeInstanceOf(Request)
      expect(await out.text()).toBe(body)
    }
    const get = toCurrentVersion({ ...held(body), method: "GET", body: null }, SERVER)
    expect(get).toBeInstanceOf(Request)
  })

  // admits: algorithmic: a method no header can carry is a 400 for the client, never a thrown defect.
  it("refuses a method that cannot be a header value", async () => {
    for (const method of ["a\nb", "é", " x", "x".repeat(300)]) {
      const out = toCurrentVersion(held(rpc(method), older("2025-11-25")), SERVER) as Response
      expect(out.status).toBe(400)
      expect(((await out.json()) as { error: { code: number } }).error.code).toBe(-32600)
    }
  })

  // admits: algorithmic: a tool name no header can carry is Base64-wrapped as the protocol says, not thrown on.
  it("carries an unsafe tool name Base64-wrapped", () => {
    const out = toCurrentVersion(held(rpc("tools/call", { name: "a\nb" }), older("2025-11-25")), SERVER) as Request
    expect(out.headers.get("mcp-name")).toBe(routingHeaderValue("a\nb"))
    expect(out.headers.get("mcp-name")).toBe("=?base64?YQpi?=")
  })

  // admits: algorithmic: arguments nested 100,000 deep (the reported crash) answer 400 and never throw.
  it("refuses arguments nested 100,000 deep", async () => {
    let deep = "1"
    for (let i = 0; i < 100_000; i++) deep = `{"a":${deep}}`
    const out = toCurrentVersion(held(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":${deep}}}`, older("2025-11-25")), SERVER) as Response
    expect(out.status).toBe(400)
  })

  // admits: boundary-io: a body that is not one message (a batch, junk, empty) is a 400.
  it.each(["[]", "not json", "", '{"jsonrpc":"1.0","id":1,"method":"x"}'])("refuses %j", (body) => {
    expect((toCurrentVersion(held(body, older("2025-11-25")), SERVER) as Response).status).toBe(400)
  })
})

describe("depthWithin", () => {
  // admits: algorithmic: brackets inside strings and escaped quotes do not count as nesting.
  it("skips string contents", () => {
    expect(depthWithin('{"a":"[[[[[[[[","b":"\\"[[["}', 2)).toBe(true)
    expect(depthWithin("[[[[1]]]]", 3)).toBe(false)
  })
})
