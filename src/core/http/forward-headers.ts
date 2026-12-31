/**
 * The header rules of `HeraHttp.forward`: what crosses to the upstream, and what of its answer
 * reaches the client.
 *
 * Invariants:
 *  - The client's credentials and edge headers never reach the upstream, and the caller's own
 *    headers are set after that drop.
 *  - An upstream response header reaches the client only when the caller allows it by name.
 *    `set-cookie`, `access-control-*` and `www-authenticate` never do: on a first-party origin they
 *    would let the upstream act as that origin.
 *  - `location` passes only as an origin-relative path, and `content-type` only as an allowed media
 *    type in canonical form, never as the raw upstream value.
 *  - Headers that describe an encoding or a framing never cross in either direction: `fetch` decodes
 *    the body, and the runtime frames it again.
 */

const DROPPED_REQUEST_HEADERS = [
  "accept-encoding",
  "authorization",
  "cf-*",
  "content-length",
  "cookie",
  "forwarded",
  "host",
  "proxy-authorization",
  "transfer-encoding",
  "true-client-ip",
  "x-forwarded-*",
  "x-real-ip",
] as const

const DENIED_RESPONSE_HEADERS = [
  "access-control-*",
  "content-encoding",
  "content-length",
  "set-cookie",
  "transfer-encoding",
  "www-authenticate",
] as const

/** The media types `HeraHttp.forward` relays when the caller names none. */
export const DEFAULT_FORWARD_CONTENT_TYPES: ReadonlyArray<string> = [
  "application/json",
  "application/octet-stream",
  "text/event-stream",
  "text/plain",
]

const OCTET_STREAM = "application/octet-stream"
/** One media type with at most a `charset=utf-8` parameter: no list and no other parameter. */
const CONTENT_TYPE_RE =
  /^\s*([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)\s*(;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/iu
/** One `/`, not followed by `/` or `\`, then no backslash, comma, whitespace or control character. */
const RELATIVE_PATH_RE = /^\/(?![/\\])[^\\,\s\u0000-\u001f\u007f]*$/u
/** Two bases of different schemes and hosts: only a path stays on both. */
const LOCATION_BASES = ["https://a.invalid", "http://b.invalid"] as const

/** Matches lower-case names against exact names and `prefix-*` patterns. */
function headerMatcher(patterns: ReadonlyArray<string>): (name: string) => boolean {
  const exact = new Set<string>()
  const prefixes: Array<string> = []
  for (const pattern of patterns) {
    const lower = pattern.toLowerCase()
    if (lower.endsWith("*")) prefixes.push(lower.slice(0, -1))
    else exact.add(lower)
  }
  return (name) => exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix))
}

const isDroppedRequestHeader = headerMatcher(DROPPED_REQUEST_HEADERS)
const isDeniedResponseHeader = headerMatcher(DENIED_RESPONSE_HEADERS)

/** The client's headers less the dropped ones, then `set` over them. */
export function forwardRequestHeaders(
  incoming: Headers,
  drop: ReadonlyArray<string>,
  set: Headers
): Headers {
  const isCallerDropped = headerMatcher(drop)
  const headers = new Headers()
  incoming.forEach((value, key) => {
    const name = key.toLowerCase()
    if (!isDroppedRequestHeader(name) && !isCallerDropped(name)) headers.append(name, value)
  })
  set.forEach((value, key) => {
    headers.set(key, value)
  })
  return headers
}

/** `media`, or `media; charset=utf-8`, for an allowed type; anything else is bytes. */
export function relayedContentType(value: string, allowed: ReadonlyArray<string>): string {
  const match = CONTENT_TYPE_RE.exec(value)
  const media = match?.[1]?.toLowerCase()
  if (media === undefined || !allowed.some((type) => type.toLowerCase() === media)) {
    return OCTET_STREAM
  }
  return match?.[2] === undefined ? media : `${media}; charset=utf-8`
}

/** The path, query and fragment `value` resolves to on `base`, or `undefined` when it leaves it. */
function pathOn(base: string, value: string): string | undefined {
  try {
    const url = new URL(value, base)
    return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : undefined
  } catch {
    return undefined
  }
}

/** The normalised path, query and fragment, or `undefined` for a value that could leave the origin. */
export function relayedLocation(value: string): string | undefined {
  if (!RELATIVE_PATH_RE.test(value)) return undefined
  const [first, second] = LOCATION_BASES.map((base) => pathOn(base, value))
  // Dot segments can normalise into `//host` (`/a/..//x`), so the result passes the same test.
  return first !== undefined && first === second && RELATIVE_PATH_RE.test(first) ? first : undefined
}

export interface ForwardResponsePolicy {
  readonly allow: ReadonlyArray<string>
  readonly contentTypes: ReadonlyArray<string>
  readonly force: Headers
}

/** The headers the client receives for an upstream answer. A 101 also keeps its subprotocol. */
export function forwardResponseHeaders(
  upstream: Headers,
  status: number,
  policy: ForwardResponsePolicy
): Headers {
  const allowed = new Set(policy.allow.map((name) => name.toLowerCase()))
  if (status === 101) allowed.add("sec-websocket-protocol")
  const headers = new Headers()
  upstream.forEach((value, key) => {
    const name = key.toLowerCase()
    if (name === "content-type") {
      headers.set(name, relayedContentType(value, policy.contentTypes))
      return
    }
    if (!allowed.has(name) || isDeniedResponseHeader(name)) return
    const relayed = name === "location" ? relayedLocation(value) : value
    if (relayed !== undefined) headers.set(name, relayed)
  })
  headers.set("x-content-type-options", "nosniff")
  policy.force.forEach((value, key) => {
    headers.set(key, value)
  })
  return headers
}
