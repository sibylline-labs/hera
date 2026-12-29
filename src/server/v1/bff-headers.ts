import { normalizeBaggage } from "../rpc/trace-context.js"

export type BffHttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"

/** Ambient per-request forwarding context read once per BFF call. */
export interface BffRequestContext {
  readonly cookie?: string | undefined
  readonly origin?: string | undefined
  readonly userAgent?: string | undefined
  readonly clientIp?: string | undefined
  readonly requestId?: string | undefined
  readonly traceparent?: string | undefined
  readonly baggage?: string | undefined
}

/** One outbound BFF request. Explicit fields override `getContext()`. */
export interface BffRequest extends BffRequestContext {
  readonly method: BffHttpMethod
  readonly path: string
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>> | undefined
}

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

export function stripQuery(path: string): string {
  const q = path.indexOf("?")
  return q === -1 ? path : path.slice(0, q)
}

export function buildBffHeaders(
  spec: {
    readonly clientIpHeader?: string | undefined
    readonly transformCookie?: ((cookie: string) => string) | undefined
    readonly getContext?: (() => BffRequestContext | undefined) | undefined
  },
  request: BffRequest
): Headers {
  const ctx = spec.getContext?.()
  const headers = new Headers(request.headers)

  const rawCookie = request.cookie ?? ctx?.cookie
  if (rawCookie !== undefined) {
    headers.set(
      "cookie",
      spec.transformCookie === undefined ? rawCookie : spec.transformCookie(rawCookie)
    )
  }

  // Never synthesize `Origin` on safe GET/HEAD reads unless explicitly passed on the request.
  const isSafeMethod = request.method === "GET" || request.method === "HEAD"
  const origin = isSafeMethod ? request.origin : (request.origin ?? ctx?.origin)
  if (origin !== undefined) {
    headers.set("origin", origin)
  }

  const userAgent = request.userAgent ?? ctx?.userAgent
  if (userAgent !== undefined) {
    headers.set("user-agent", userAgent)
  }

  const clientIp = request.clientIp ?? ctx?.clientIp
  if (clientIp !== undefined) {
    headers.set(spec.clientIpHeader ?? "x-forwarded-for", clientIp)
  }

  const requestId = request.requestId ?? ctx?.requestId
  if (requestId !== undefined) {
    headers.set("x-request-id", requestId)
  }

  const traceparent = request.traceparent ?? ctx?.traceparent
  if (traceparent !== undefined) {
    headers.set("traceparent", traceparent)
  }

  const baggage = normalizeBaggage(request.baggage ?? ctx?.baggage)
  if (baggage !== undefined) {
    headers.set("baggage", baggage)
  }

  if (request.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }

  return headers
}
