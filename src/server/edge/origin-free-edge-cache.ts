/**
 * Public data kept at Cloudflare's edge, one copy for every caller.
 *
 * Invariants:
 *  - A stored reply is built here from a body and a content type alone. Nothing of the caller it was first
 *    fetched for (an origin, a cookie, a header) can reach the next one.
 *  - Only a `200` is stored. Anything else goes back to the caller as it came.
 *  - The cache is a hint: when it cannot be read or written, the data is fetched.
 *
 * Use it only for data that is the same for everyone: a body that depends on who asked is stored too.
 */

/** The part of `caches.default` this uses. */
export interface HeraEdgeCacheStore {
  readonly match: (key: Request) => Promise<Response | undefined>
  readonly put: (key: Request, reply: Response) => Promise<void>
}

export interface HeraReadThroughOptions {
  /** The question. Its query is sorted and its fragment dropped, so one question has one address. */
  readonly url: string
  /** How long the edge and the caller may keep the answer: a positive whole number. */
  readonly seconds: number
  readonly ctx: { readonly waitUntil: (task: Promise<unknown>) => void }
  /** A reply header that says `hit` or `miss`. */
  readonly hitHeader?: string | undefined
  /** Defaults to `caches.default`. */
  readonly cache?: HeraEdgeCacheStore | undefined
}

const defaultCache = (): HeraEdgeCacheStore =>
  (globalThis as unknown as { readonly caches: { readonly default: HeraEdgeCacheStore } }).caches.default

function keyOf(url: string): Request {
  const address = new URL(url)
  address.searchParams.sort()
  address.hash = ""
  return new Request(address.href)
}

const build = (body: BodyInit | null, type: string | null, cacheControl: string): Response => {
  const headers = new Headers({ "cache-control": cacheControl })
  if (type !== null) headers.set("content-type", type)
  return new Response(body, { headers })
}

/** For a `GET`. The held answer to `url`, or `fetchFresh`'s, which is then held for `seconds`. */
export async function readThrough(
  options: HeraReadThroughOptions,
  fetchFresh: () => Promise<Response>
): Promise<Response> {
  const { url, seconds, ctx, hitHeader } = options
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new RangeError("originFreeEdgeCache: seconds must be a positive whole number")
  }
  const store = options.cache ?? defaultCache()
  const key = keyOf(url)
  const forCaller = (body: BodyInit | null, type: string | null, cache: "hit" | "miss"): Response => {
    const reply = build(body, type, `private, max-age=${seconds}`)
    if (hitHeader !== undefined) reply.headers.set(hitHeader, cache)
    return reply
  }

  const held = await store.match(key).catch(() => undefined)
  if (held !== undefined) return forCaller(held.body, held.headers.get("content-type"), "hit")

  const fresh = await fetchFresh()
  if (fresh.status !== 200) return fresh
  const body = await fresh.arrayBuffer()
  const type = fresh.headers.get("content-type")
  ctx.waitUntil(store.put(key, build(body, type, `public, s-maxage=${seconds}`)).catch(() => undefined))
  return forCaller(body, type, "miss")
}

export const originFreeEdgeCache = { readThrough } as const
