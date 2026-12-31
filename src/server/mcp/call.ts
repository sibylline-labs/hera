import * as Context from "effect/Context"
import type { RequestId } from "../../core/schema/index.js"
import type { HttpRpcRequest } from "../rpc/http-envelope.js"

/**
 * The HTTP request a tool call arrived in, exactly as sent, and the id its logs and its response
 * carry. A tool lists it in `dependencies` to read the headers and the body bytes a signature
 * covers.
 */
export class HeraMcpCall extends Context.Service<
  HeraMcpCall,
  { readonly request: HttpRpcRequest; readonly requestId: RequestId }
>()("@sibylline-labs/hera/mcp/Call") {}
