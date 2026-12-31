import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Cause from "effect/Cause"
import type { HeraWireErrorCode } from "../../core/errors/domain-code.js"
import { HeraError } from "../../core/errors/index.js"
import { runCallback } from "../../core/fn/callback-result.js"
import { fn } from "../../core/fn/index.js"
import { createHeraLogger, type HeraLogFields } from "../../core/logger/index.js"
import { safeErrorName } from "../../core/telemetry/stack.js"
import { type BffFetcher, fetchOverBinding } from "../v1/bff-client.js"

/** The two lines a pass-through writes. A logger with an event registry lists both. */
export type HeraBffLogEvent = "hera.bff.failed" | "hera.bff.upstream_error"

/** What a pass-through logs with: a `HeraLogger`, a `HeraEventLogger` or its `.sync` twin. */
export interface HeraBffLogger {
  readonly error: (event: HeraBffLogEvent, fields: HeraLogFields) => Effect.Effect<void> | void
}

export interface HeraBffPassthroughSpec {
  /** The portal's own service name, for the default logger. */
  readonly service: string
  /** The service binding. `undefined` or `null` answers `unboundCode` on every call. */
  readonly binding: BffFetcher | null | undefined
  /** Makes the upstream URL absolute, e.g. `https://acme-accounts`. The binding picks the Worker, not the host. */
  readonly origin: string
  /** The browser's request headers that cross. Every other one stays on the portal. Default `["cookie", "origin"]`. */
  readonly forwardHeaders?: ReadonlyArray<string> | undefined
  /** The `503` code when the call rejects or its request cannot be built, e.g. `accounts_unavailable`. */
  readonly code: `${string}_unavailable`
  /** The `503` code when there is no binding. Default `code`. */
  readonly unboundCode?: HeraWireErrorCode | undefined
  /** Defaults to `createHeraLogger({ service })`. */
  readonly logger?: HeraBffLogger | undefined
}

export interface HeraBffForwardOptions {
  /** The portal's own headers. They cross whatever the allow-list says, and win over the browser's. */
  readonly headers?: Headers | Readonly<Record<string, string>> | undefined
  /** A fixed label for the log line, e.g. `/api/auth/*`. The real path is never logged: it can hold a token. */
  readonly route?: string | undefined
}

/** One call a portal's server function makes. */
export interface HeraBffCall extends HeraBffForwardOptions {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"
  /** The upstream path with its query string. */
  readonly path: string
  /** The browser's request headers, read through `forwardHeaders`. */
  readonly incoming?: Headers | undefined
  /** Sent as JSON. A string is sent as it is. */
  readonly body?: unknown
}

export interface HeraBffPassthrough {
  /** Sends one call. The browser's `origin` crosses only on a method that writes. */
  readonly send: (call: HeraBffCall) => Promise<Response>
  /** Sends the browser's own request: its method, path, query, allowed headers and body stream. */
  readonly forward: (request: Request, options?: HeraBffForwardOptions) => Promise<Response>
}

const DEFAULT_FORWARD_HEADERS = ["cookie", "origin"] as const
/** What a raw body's bytes mean. Without them the upstream cannot read the body. */
const BODY_HEADERS = ["content-type", "content-encoding"] as const

function pickHeaders(incoming: Headers | undefined, names: ReadonlyArray<string>): Headers {
  const headers = new Headers()
  for (const name of names) {
    const value = incoming?.get(name)
    if (value) headers.set(name, value)
  }
  return headers
}

function withOwnHeaders(headers: Headers, own: HeraBffForwardOptions["headers"]): Headers {
  new Headers(own).forEach((value, name) => headers.set(name, value))
  return headers
}

/** `redirect: "manual"`: a redirect followed inside the binding would lose its `Set-Cookie` and `Location`. */
function upstreamRequest(
  url: string,
  init: { readonly method: string; readonly headers: Headers; readonly body?: BodyInit | undefined }
): Request {
  const { method, headers, body } = init
  return new Request(url, {
    method,
    headers,
    redirect: "manual",
    // `duplex` is what Node asks for with a stream body; workerd ignores it.
    ...(body === undefined ? {} : { body, duplex: "half" }),
  })
}

function jsonRequest(origin: string, names: ReadonlyArray<string>, call: HeraBffCall): Request {
  const headers = pickHeaders(call.incoming, names)
  if (call.method === "GET" || call.method === "HEAD") headers.delete("origin")
  const { body } = call
  if (body !== undefined) headers.set("content-type", "application/json")
  return upstreamRequest(`${origin}${call.path.startsWith("/") ? "" : "/"}${call.path}`, {
    method: call.method,
    headers: withOwnHeaders(headers, call.headers),
    body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
  })
}

function rawRequest(
  origin: string,
  names: ReadonlyArray<string>,
  request: Request,
  options: HeraBffForwardOptions | undefined
): Request {
  const { pathname, search } = new URL(request.url)
  const { body, method } = request
  const headers = pickHeaders(request.headers, body === null ? names : [...names, ...BODY_HEADERS])
  return upstreamRequest(`${origin}${pathname}${search}`, {
    method,
    headers: withOwnHeaders(headers, options?.headers),
    ...(body === null ? {} : { body }),
  })
}

function errorName(cause: unknown): string {
  try {
    return safeErrorName(cause instanceof Error ? cause.name : typeof cause)
  } catch {
    return "Error"
  }
}

/**
 * Builds a portal's pass-through to the Worker behind a service binding. Both methods answer the
 * upstream `Response` as it came (status, body, `Location` and every `Set-Cookie`), or a `503`
 * problem+json when there is no binding or the call rejects. They try once and never reject.
 * Nothing here reads the session: the upstream decides who the caller is.
 */
export function bffPassthrough(spec: HeraBffPassthroughSpec): HeraBffPassthrough {
  const origin = spec.origin.replace(/\/+$/, "")
  const names = spec.forwardHeaders ?? DEFAULT_FORWARD_HEADERS
  const logger: HeraBffLogger = spec.logger ?? createHeraLogger({ service: spec.service })

  // A logger that throws must not replace the answer.
  const log = (event: HeraBffLogEvent, fields: HeraLogFields) =>
    Effect.exit(runCallback(() => logger.error(event, fields)))

  const exchange = fn("Hera.bffPassthrough")(function* (
    method: string,
    route: string | undefined,
    build: () => Request
  ) {
    const line = { method, ...(route === undefined ? {} : { route }) }
    const refuse = function* (code: HeraWireErrorCode, error: string) {
      yield* log("hera.bff.failed", { ...line, code, error })
      return HeraError.toResponse(new HeraError({ code, httpStatus: 503 }))
    }
    const { binding } = spec
    if (binding === undefined || binding === null) {
      return yield* refuse(spec.unboundCode ?? spec.code, "Unbound")
    }
    const sent = yield* Effect.exit(fetchOverBinding(binding, build))
    if (Exit.isFailure(sent)) {
      return yield* refuse(spec.code, errorName(Cause.squash(sent.cause)))
    }
    if (sent.value.status >= 500) {
      yield* log("hera.bff.upstream_error", { ...line, status: sent.value.status })
    }
    return sent.value
  })

  return {
    send: (call) =>
      Effect.runPromise(exchange(call.method, call.route, () => jsonRequest(origin, names, call))),
    forward: (request, options) =>
      Effect.runPromise(
        exchange(request.method, options?.route, () => rawRequest(origin, names, request, options))
      ),
  }
}
