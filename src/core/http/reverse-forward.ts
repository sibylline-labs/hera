/**
 * `HeraHttp.forward`: relays a request to one pinned origin with the caller's credentials, and
 * answers with a rebuilt response.
 *
 * Invariants:
 *  - The credentials in `setHeaders` go only to `origin`, on exactly the path the caller gave. A
 *    path the URL parser would change is refused, so what the caller checked is what is sent.
 *  - Every refusal happens before `fetch`: nothing is sent.
 *  - Every response is rebuilt, a `101` around the upstream `webSocket`; none is returned as it came.
 *  - Bodies stream both ways, never buffered or capped, and a redirect is answered, never followed.
 *  - An error carries no query, header value or userinfo. What `fetch` threw is kept as its name and
 *    code only, because a runtime can put the whole URL on it.
 *  - Nothing an upstream sends is a defect: a status `Response` cannot hold is a typed failure, and
 *    its reason phrase never crosses.
 */
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import { bearerOrigin } from "./bearer-origin.js"
import { buildRequestHeaders, type HttpHeaderValue } from "./body-reader.js"
import { type HeraHttpError, makeNetworkHttpError, makeStatusHttpError } from "./errors.js"
import { cancelBody } from "./exchange-parts.js"
import {
  DEFAULT_FORWARD_CONTENT_TYPES,
  forwardRequestHeaders,
  forwardResponseHeaders,
} from "./forward-headers.js"

/** What `transformBody` sees of the upstream response, its headers unfiltered. */
export interface HeraForwardUpstream {
  readonly status: number
  readonly headers: Headers
}

export interface HeraForwardOptions {
  /**
   * The one origin this call may reach, with no path, query or userinfo: `https:`, or `http:` on
   * loopback (`HeraHttp.bearerOrigin`). An upstream with several hosts picks one per call.
   */
  readonly origin: string | URL
  /** The escaped upstream path, sent exactly as given or refused. Defaults to the request's own path. */
  readonly path?: string | undefined
  /** The upstream query, with or without its `?`. Defaults to the request's own; `""` sends none. */
  readonly search?: string | undefined
  /**
   * Replaces the request's body, for a caller that read the start of the stream and puts it back in
   * front of the rest. A `GET` or `HEAD` never sends one.
   */
  readonly body?: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer> | string | null | undefined
  /**
   * More client headers to drop: names, or `prefix-*`. Always dropped: `authorization`, `cookie`,
   * `proxy-authorization`, `host`, `cf-*`, `x-forwarded-*`, `forwarded`, `x-real-ip`,
   * `true-client-ip`, `accept-encoding`, `content-length` and `transfer-encoding`.
   */
  readonly dropHeaders?: ReadonlyArray<string> | undefined
  /**
   * Set after the drop: the upstream's credentials go here. The client's own header of each name is
   * dropped even when the value is `undefined`, so an unset value never lets the client's through.
   */
  readonly setHeaders?: Readonly<Record<string, HttpHeaderValue | undefined>> | undefined
  /**
   * The upstream response headers the client may see, by exact name; none by default. `location`
   * passes only as an origin-relative path. `set-cookie`, `access-control-*`, `www-authenticate`,
   * `content-encoding`, `content-length` and `transfer-encoding` never pass, even when named here.
   */
  readonly allowResponseHeaders?: ReadonlyArray<string> | undefined
  /**
   * The media types relayed as `content-type`; any other becomes `application/octet-stream`.
   * Replaces the default: JSON, `text/event-stream`, `text/plain` and octet-stream.
   */
  readonly allowContentTypes?: ReadonlyArray<string> | undefined
  /** Set last on every response, over anything the upstream sent. */
  readonly forceResponseHeaders?: Readonly<Record<string, string>> | undefined
  /**
   * Answers a stream to pipe the response body through, or `undefined` to relay it unchanged. Not
   * called for a `101`, `204`, `205` or `304`, or when `fetch` gives no body. A throw is a defect.
   */
  readonly transformBody?:
    | ((upstream: HeraForwardUpstream) => TransformStream<Uint8Array, Uint8Array> | undefined)
    | undefined
  /**
   * Ends the exchange, a response body still streaming included: a revoked grant, a deadline. After a
   * `101` on workerd it closes the socket only while the request is held open: pass `ctx.waitUntil` a
   * promise that settles once the signal aborts.
   */
  readonly signal?: AbortSignal | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
}

/** Statuses `new Response` refuses to build with a body. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304])

interface Refusal {
  readonly url: string
  readonly why: string
}

/** The upstream URL, or why it is refused. `url` on a refusal never holds userinfo or a query. */
function pinnedUrl(request: Request, options: HeraForwardOptions): Result.Result<URL, Refusal> {
  const checked = bearerOrigin(options.origin)
  if (Result.isFailure(checked)) {
    return Result.fail({ url: "", why: `origin refused (${checked.failure})` })
  }
  const { origin, href } = checked.success
  if (href !== `${origin}/`) {
    return Result.fail({ url: origin, why: "origin has a path, query, fragment or userinfo" })
  }
  const own = new URL(request.url)
  const path = options.path ?? own.pathname
  const url = new URL(origin)
  url.pathname = path
  if (url.origin !== origin || url.pathname !== path) {
    return Result.fail({ url: origin, why: "path is not in the form it would be sent" })
  }
  url.search = options.search ?? own.search
  return Result.succeed(url)
}

/** The headers, or `undefined` when a name or value is invalid: the runtime's error can quote it. */
function validHeaders(input: HeraForwardOptions["setHeaders"]): Headers | undefined {
  try {
    return buildRequestHeaders(input, false)
  } catch {
    return undefined
  }
}

function forwardInit(
  request: Request,
  headers: Headers,
  options: HeraForwardOptions,
  interrupted: AbortSignal
): RequestInit {
  const sendsBody = request.method !== "GET" && request.method !== "HEAD"
  const body = sendsBody ? (options.body === undefined ? request.body : options.body) : null
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    body: body as BodyInit | null,
    redirect: "manual",
    signal:
      options.signal === undefined ? interrupted : AbortSignal.any([interrupted, options.signal]),
  }
  if (body instanceof ReadableStream) init.duplex = "half"
  return init
}

const codeOf = (error: unknown): string | undefined => {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  return typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/u.test(code) ? code : undefined
}

/** The name and code of what `fetch` threw. Bun puts the full URL on the error, query included. */
function thrownBy(error: unknown): { readonly name: string; readonly code?: string } {
  if (!(error instanceof Error)) return { name: "unknown" }
  const code = codeOf(error) ?? codeOf(error.cause)
  return code === undefined ? { name: error.name } : { name: error.name, code }
}

/**
 * With a `signal`, an untransformed body still goes through a stream of ours: workerd stops running
 * a request's code once it returns a body straight from `fetch`, so the abort would never fire.
 */
function rebuild(upstream: Response, headers: Headers, options: HeraForwardOptions): Response {
  const { status } = upstream
  if (NULL_BODY_STATUSES.has(status) || upstream.body === null) {
    return new Response(null, { status, headers })
  }
  const transform =
    options.transformBody?.({ status, headers: upstream.headers }) ??
    (options.signal === undefined ? undefined : new TransformStream<Uint8Array, Uint8Array>())
  const body = transform === undefined ? upstream.body : upstream.body.pipeThrough(transform)
  return new Response(body, { status, headers })
}

/**
 * Relays `request` to `options.origin` and answers the client's response: HTTP, Server-Sent Events
 * and WebSocket upgrades alike. Every upstream status is a success, a 4xx, 5xx or 3xx included.
 *
 * Fails with a `HeraHttpError`: `NetworkError` when `fetch` threw (`cause` is its name and code), or,
 * with a `cause` that starts `HeraHttp.forward:`, when an option was refused and nothing was sent;
 * `HttpStatusError` for a `1xx` that is not a usable upgrade, or a status over 599. There is no timeout: wrap it in `Effect.timeout`, which aborts
 * the `fetch` and does not limit a body already streaming.
 */
export function forward(
  request: Request,
  options: HeraForwardOptions
): Effect.Effect<Response, HeraHttpError> {
  return Effect.suspend(() => {
    const { method } = request
    const refuse = (refusal: Refusal) =>
      Effect.fail(makeNetworkHttpError(refusal.url, method, `HeraHttp.forward: ${refusal.why}`))

    const pinned = pinnedUrl(request, options)
    if (Result.isFailure(pinned)) return refuse(pinned.failure)
    const url = pinned.success
    const shownUrl = `${url.origin}${url.pathname}`

    const set = validHeaders(options.setHeaders)
    if (set === undefined) return refuse({ url: shownUrl, why: "setHeaders is invalid" })
    const force = validHeaders(options.forceResponseHeaders)
    if (force === undefined) return refuse({ url: shownUrl, why: "forceResponseHeaders is invalid" })

    const send = options.fetch ?? globalThis.fetch
    const drop = [...(options.dropHeaders ?? []), ...Object.keys(options.setHeaders ?? {})]
    const headers = forwardRequestHeaders(request.headers, drop, set)
    const policy = {
      allow: options.allowResponseHeaders ?? [],
      contentTypes: options.allowContentTypes ?? DEFAULT_FORWARD_CONTENT_TYPES,
      force,
    }

    return Effect.tryPromise({
      try: (interrupted) => send(url.href, forwardInit(request, headers, options, interrupted)),
      catch: (cause) => makeNetworkHttpError(shownUrl, method, thrownBy(cause)),
    }).pipe(
      Effect.flatMap((upstream) => {
        const { status } = upstream
        const relayed = forwardResponseHeaders(upstream.headers, status, policy)
        if (status >= 200 && status <= 599) {
          return Effect.sync(() => rebuild(upstream, relayed, options))
        }
        const { webSocket } = upstream as { readonly webSocket?: unknown }
        if (status !== 101 || webSocket === undefined || webSocket === null) {
          cancelBody(upstream)
          return Effect.fail(makeStatusHttpError(shownUrl, method, status, ""))
        }
        // `webSocket` is workerd's own `ResponseInit` field, unknown to a consumer without its types.
        const init = { status, headers: relayed, webSocket } as unknown as ResponseInit
        return Effect.sync(() => new Response(null, init))
      })
    )
  })
}
