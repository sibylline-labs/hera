/**
 * A sessionless MCP server over Effect's request-scoped HTTP layer, as one function.
 *
 * Invariants:
 *  - The server holds nothing of any request: it is built once on first use, and each call brings
 *    its own `HeraMcpCall` and services.
 *  - A tool reads the request as sent: the body bytes are read once, capped, and handed over as
 *    they came, whatever version the client speaks.
 *  - A body over `maxBodyBytes` is refused 413 before the server runs.
 *  - Every response carries `x-request-id`, the id the tool saw.
 *  - No input makes `serve` reject: a thrown `HeraError` is its problem response, any other
 *    defect a 500 problem response with `onDefect` told first.
 */
import * as Context from "effect/Context"
import * as Layer from "effect/Layer"
import { McpProtocol, McpServer } from "effect/ai"
import type { Tool, Toolkit } from "effect/ai"
import { HttpRouter, HttpServer } from "effect/http"
import { HeraError } from "../../core/errors/index.js"
import type { RequestId } from "../../core/schema/index.js"
import { resolveRequestId } from "../routes/headers.js"
import { isHttpRpcRequest, toHttpRpcRequest, type HttpRpcRequest } from "../rpc/http-envelope.js"
import { HeraMcpCall } from "./call.js"
import { toCurrentVersion } from "./legacy.js"

/** Default body cap: 1 MiB, far over any tool call a model writes. */
export const MCP_MAX_BODY_BYTES = 1024 * 1024

/**
 * What `serve` needs. It names Effect AI's `Toolkit` and `Tool` types, which Effect marks unstable.
 *
 * @stability unstable
 */
export interface HeraMcpOptions<Tools extends Record<string, Tool.Any>, E> {
  readonly name: string
  readonly version: string
  readonly instructions?: string | undefined
  /** The path the server answers on. Default `/mcp`. */
  readonly path?: `/${string}` | undefined
  readonly tools: Toolkit.Toolkit<Tools>
  readonly handlers: Layer.Layer<Tool.HandlersFor<Tools>, E>
  /** Byte cap for a request body. Default `MCP_MAX_BODY_BYTES`. */
  readonly maxBodyBytes?: number | undefined
  /** Origins a browser may call from. Default none: a request with an `origin` is the server's to refuse. */
  readonly allowedOrigins?: ReadonlyArray<string> | undefined
  /** Told of a defect that is not a `HeraError`; the error text is not logged here. */
  readonly onDefect?: ((error: unknown, requestId: RequestId) => void) | undefined
}

/** A request, or the envelope of one that crossed a Service Binding. */
export type HeraMcpRequest = Request | HttpRpcRequest

export type HeraMcpHandler<S = never> = (
  request: HeraMcpRequest,
  services?: Context.Context<S>
) => Promise<Response>

const withRequestId = (response: Response, requestId: RequestId): Response => {
  const headers = new Headers(response.headers)
  headers.set("x-request-id", requestId)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** The held request: an envelope as is (its body capped), a `Request` read whole up to the cap. */
async function hold(input: HeraMcpRequest, maxBytes: number): Promise<HttpRpcRequest> {
  if (!(input instanceof Request) && isHttpRpcRequest(input)) {
    if (input.body !== null && input.body.byteLength > maxBytes) {
      throw HeraError.payloadTooLarge(undefined, { fields: { maxBytes } })
    }
    return input
  }
  return toHttpRpcRequest(input as Request, { maxBytes })
}

/**
 * The toolkit and its handlers as one layer. The tools' own dependencies (`HeraMcpCall` and the
 * caller's services) are discharged per request by the context `serve` passes, not by a layer, so
 * their markers are erased here at the one seam that cannot name them.
 */
function registrations<Tools extends Record<string, Tool.Any>, E>(
  // The options are this file's own type, unstable only because they name Effect AI's `Toolkit`.
  // @effect-diagnostics-next-line unstableApiUsage:off
  options: HeraMcpOptions<Tools, E>
): Layer.Layer<never, E> {
  return McpServer.toolkit(options.tools).pipe(Layer.provide(options.handlers)) as Layer.Layer<never, E>
}

/**
 * `(request, services?) => Promise<Response>` for one toolkit; see the guide.
 *
 * It names Effect AI's `Toolkit` and `Tool` types, which Effect marks unstable.
 *
 * @stability unstable
 */
export function serve<Tools extends Record<string, Tool.Any>, E, S = never>(
  // The options are this file's own type, unstable only because they name Effect AI's `Toolkit`.
  // @effect-diagnostics-next-line unstableApiUsage:off
  options: HeraMcpOptions<Tools, E>
): HeraMcpHandler<S> {
  const maxBytes = options.maxBodyBytes ?? MCP_MAX_BODY_BYTES
  const info = { name: options.name, version: options.version, instructions: options.instructions }
  let web: ReturnType<typeof HttpRouter.toWebHandler> | undefined
  const server = () =>
    (web ??= HttpRouter.toWebHandler(
      McpServer.layerHttpRequestScoped({
        ...info,
        path: options.path ?? "/mcp",
        protocols: [McpProtocol.v2026_07_28],
        ...(options.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
        registrations: registrations(options),
      }).pipe(Layer.provide(HttpServer.layerServices)),
      { disableLogger: true }
    ))

  return async (input, services) => {
    const requestId = resolveRequestId(input instanceof Request ? input : new Request(input.url, { headers: input.headers.map(([n, v]): [string, string] => [n, v]) }))
    try {
      const held = await hold(input, maxBytes)
      const next = toCurrentVersion(held, info)
      if (next instanceof Response) return withRequestId(next, requestId)
      const call = Context.make(HeraMcpCall, { request: held, requestId })
      const context = services === undefined ? call : Context.merge(services, call)
      return withRequestId(await server().handler(next, context as Context.Context<unknown>), requestId)
    } catch (error) {
      if (!(error instanceof HeraError)) options.onDefect?.(error, requestId)
      return withRequestId(HeraError.toResponse(error, { requestId }), requestId)
    }
  }
}
