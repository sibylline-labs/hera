/**
 * Reading one JSON-RPC message from request bytes, with the bounds a hostile sender needs.
 *
 * Invariants:
 *  - The depth of the JSON is counted on the bytes before any parse, so no nesting reaches the
 *    parser or `JSON.stringify` deeper than `MAX_JSON_DEPTH`.
 *  - A routing value (a method, a tool name) is carried in a header only when it can be: a name
 *    that is not plain visible ASCII is Base64-wrapped as the protocol says, a method that is not
 *    plain is refused.
 *  - Nothing here throws: a bad message is a `failure` value.
 */
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

export const MAX_JSON_DEPTH = 64

const BASE64_PREFIX = "=?base64?"
const BASE64_SUFFIX = "?="

const Message = Schema.fromJsonString(
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
    method: Schema.String,
    params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  })
)
const decodeMessage = Schema.decodeUnknownResult(Message)

export type JsonRpcMessage = typeof Message.Type

/** Whether the JSON text nests objects or arrays no deeper than `limit`; strings are skipped. */
export function depthWithin(text: string, limit: number): boolean {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (inString) {
      if (c === 92) i++
      else if (c === 34) inString = false
    } else if (c === 34) inString = true
    else if (c === 123 || c === 91) {
      if (++depth > limit) return false
    } else if (c === 125 || c === 93) depth--
  }
  return true
}

/** A method that can be sent as a header value unchanged, which is how the server checks it. */
export const isPlainHeaderValue = (value: string): boolean =>
  value.length <= 256 && /^[\x20-\x7e]+$/.test(value) && value.trim() === value

/** A routing name as the `Mcp-Name` header carries it: itself when plain, else Base64-wrapped. */
export function routingHeaderValue(name: string): string {
  if (
    isPlainHeaderValue(name) &&
    !(name.startsWith(BASE64_PREFIX) && name.endsWith(BASE64_SUFFIX))
  ) {
    return name
  }
  const bytes = new TextEncoder().encode(name)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return `${BASE64_PREFIX}${btoa(binary)}${BASE64_SUFFIX}`
}

export type ReadMessage =
  | { readonly _tag: "ok"; readonly message: JsonRpcMessage }
  | { readonly _tag: "failure"; readonly code: -32600 | -32700; readonly message: string }

/** One JSON-RPC message from the body bytes, or why it is not one. */
export function readMessage(body: ArrayBuffer | null): ReadMessage {
  const text = new TextDecoder().decode(body ?? new ArrayBuffer(0))
  if (!depthWithin(text, MAX_JSON_DEPTH)) {
    return { _tag: "failure", code: -32600, message: "The message nests too deeply" }
  }
  const decoded = decodeMessage(text)
  if (Result.isFailure(decoded)) {
    return { _tag: "failure", code: -32600, message: "Send one JSON-RPC message in each request" }
  }
  if (!isPlainHeaderValue(decoded.success.method)) {
    return { _tag: "failure", code: -32600, message: "The method cannot be routed" }
  }
  return { _tag: "ok", message: decoded.success }
}
