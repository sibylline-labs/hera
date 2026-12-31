/**
 * Lets clients of the older, session-based MCP versions use a server that keeps no sessions.
 *
 * Invariants:
 *  - A request already at the current version, a browser's cross-origin call and anything that is
 *    not a POST go to the server as sent: what the server itself refuses is left to it.
 *  - A client message is never answered with a throw: a bad one is a 400 JSON-RPC error.
 *  - The restated request carries the routing headers the current version checks, set from the
 *    body, never from what the client sent.
 */
import type { HttpRpcRequest } from "../rpc/http-envelope.js"
import { CURRENT_VERSION, isOlderVersion, OLDER_VERSIONS } from "./versions.js"
import { readMessage, routingHeaderValue } from "./message.js"

export interface HeraMcpServerInfo {
  readonly name: string
  readonly version: string
  readonly instructions?: string | undefined
}

const refusal = (code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status: 400 })

/** A request for the current version's server, or the answer when none is needed. */
export function toCurrentVersion(
  held: HttpRpcRequest,
  server: HeraMcpServerInfo
): Request | Response {
  const headers = new Headers(held.headers.map(([name, value]): [string, string] => [name, value]))
  const unchanged = () =>
    new Request(held.url, {
      method: held.method,
      headers,
      ...(held.body === null ? {} : { body: held.body }),
    })
  const version = headers.get("mcp-protocol-version")
  if (
    held.method !== "POST" ||
    headers.has("origin") ||
    (version !== null && !isOlderVersion(version))
  ) {
    return unchanged()
  }
  const read = readMessage(held.body)
  if (read._tag === "failure") return refusal(read.code, read.message)
  const { id, method, params = {} } = read.message
  if (id === undefined) return new Response(null, { status: 202 })
  if (method === "initialize") {
    const asked = params["protocolVersion"]
    const { instructions, ...serverInfo } = server
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: isOlderVersion(asked) ? asked : OLDER_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo,
        ...(instructions === undefined ? {} : { instructions }),
      },
    })
  }
  if (method === "ping") return Response.json({ jsonrpc: "2.0", id, result: {} })

  headers.set("mcp-protocol-version", CURRENT_VERSION)
  headers.set("mcp-method", method)
  headers.delete("mcp-name")
  if (typeof params["name"] === "string") headers.set("mcp-name", routingHeaderValue(params["name"]))
  headers.delete("content-length")
  const claims = {
    "io.modelcontextprotocol/protocolVersion": CURRENT_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
  }
  return new Request(held.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: claims } }),
  })
}
