import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { forward as fromCore } from "../src/core/index.js"
import { forward, type HeraForwardOptions, HeraHttpError } from "../src/core/http/index.js"
import { HeraHttp } from "../src/index.js"

const ORIGIN = "https://upstream.example"
const CLIENT = "https://app.example"
const SECRET = "port-token-value"

interface Sent {
  readonly url: string
  readonly init: RequestInit & { readonly duplex?: string }
}

/** A `fetch` that records what it was given and answers `reply`. */
function upstream(reply: () => Response | Promise<Response> = () => new Response("ok")) {
  const sent: Array<Sent> = []
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init })
    return reply()
  }) as unknown as typeof globalThis.fetch
  return { sent, fetch }
}

const run = (request: Request, options: HeraForwardOptions): Promise<Response> =>
  Effect.runPromise(forward(request, options))

const failure = (request: Request, options: HeraForwardOptions): Promise<HeraHttpError> =>
  Effect.runPromise(Effect.flip(forward(request, options)))

const sentHeaders = (sent: ReadonlyArray<Sent>): Headers => new Headers(sent[0]?.init.headers)

/** Relays a reply holding `headers` and answers what the client sees. */
async function relayed(headers: HeadersInit, options: Partial<HeraForwardOptions> = {}): Promise<Response> {
  const { fetch } = upstream(() => new Response("body", { headers }))
  return run(new Request(`${CLIENT}/x`), { origin: ORIGIN, fetch, ...options })
}

describe("HeraHttp.forward: where a request may go", () => {
  // admits: algorithmic: the URL parser has more rewrites than a table can list; each one would send
  // the credential to a path, or a host, the caller did not check.
  it("sends any path exactly as given to the pinned origin, or sends nothing", async () => {
    const segment = fc.constantFrom("/", "//", "\\", "..", ".", "%2e%2e", "%2F", "?", "#", "@", ":", "evil.test", "https:", "a", " ", "\t", "é")
    const paths = fc.oneof(fc.string(), fc.array(segment, { maxLength: 8 }).map((parts) => `/${parts.join("")}`))
    await fc.assert(
      fc.asyncProperty(paths, async (path) => {
        const { sent, fetch } = upstream()
        await Effect.runPromiseExit(forward(new Request(`${CLIENT}/x`), { origin: ORIGIN, path, search: "", fetch }))
        for (const { url } of sent) {
          expect(url).toBe(`${ORIGIN}${path}`)
          expect(new URL(url).origin).toBe(ORIGIN)
        }
      }),
      { numRuns: 500 }
    )
  })

  // admits: algorithmic: the property above also holds for a forward that refuses everything.
  it.each(["/", "//evil.test/x", "/a%20b/%2F", "/v1/:run/@me;a=1"])("forwards %s", async (path) => {
    const { sent, fetch } = upstream()
    await run(new Request(`${CLIENT}/x?q=1`), { origin: ORIGIN, path, fetch })
    expect(sent.map(({ url }) => url)).toEqual([`${ORIGIN}${path}?q=1`])
  })

  // admits: algorithmic: a dot segment would pass a caller's prefix check and then leave the prefix.
  it.each(["/ok/%2e%2e/admin", "/ok/../admin", "/ok\\admin", "/ok?admin=1", "ok", "https://evil.test/"])(
    "refuses the path %s and sends nothing",
    async (path) => {
      const { sent, fetch } = upstream()
      const error = await failure(new Request(`${CLIENT}/x`), { origin: ORIGIN, path, fetch })
      expect(error).toMatchObject({ reason: "NetworkError", url: ORIGIN })
      expect(error.status).toBeUndefined()
      expect(sent).toEqual([])
    }
  )

  // admits: boundary-io: the origin is a configured string, and it decides who gets the credential.
  it.each(["http://upstream.example", "https://user:hunter2@upstream.example", `${ORIGIN}/base`, `${ORIGIN}/?a=1`, "upstream.example"])(
    "refuses the origin %s and sends nothing",
    async (origin) => {
      const { sent, fetch } = upstream()
      const error = await failure(new Request(`${CLIENT}/x`), { origin, fetch })
      expect(String(error.cause)).toMatch(/^HeraHttp\.forward: origin/)
      expect(JSON.stringify(error)).not.toContain("hunter2")
      expect(sent).toEqual([])
    }
  )

  // admits: integration: the root, /core and /http must hand out the same primitive.
  it("is one function on every entry point", () => {
    expect(HeraHttp.forward).toBe(forward)
    expect(fromCore).toBe(forward)
  })
})

describe("HeraHttp.forward: the request", () => {
  // admits: boundary-io: header names are case-insensitive on the wire, and one that slips through
  // hands the client's credential to the upstream.
  it("drops the client's credentials and edge headers, keeps the rest, then sets the caller's", async () => {
    const { sent, fetch } = upstream()
    const request = new Request(`${CLIENT}/x`, {
      headers: {
        Authorization: "Bearer client",
        Cookie: "session=client",
        "Proxy-Authorization": "Basic client",
        Forwarded: "for=192.0.2.1",
        Host: "app.example",
        "True-Client-IP": "192.0.2.1",
        "Transfer-Encoding": "chunked",
        "X-Unset": "client-forged",
        "CF-Connecting-IP": "192.0.2.1",
        "X-Forwarded-For": "192.0.2.1",
        "X-Real-IP": "192.0.2.1",
        "Accept-Encoding": "zstd",
        "X-Internal-Org": "org",
        "X-Egress-Token": "client",
        Accept: "text/event-stream",
        "Sec-WebSocket-Protocol": "pty.v1",
        Upgrade: "websocket",
      },
    })
    await run(request, {
      origin: ORIGIN,
      fetch,
      dropHeaders: ["X-Internal-*", "x-egress-token"],
      setHeaders: { "x-sandbox-token": Redacted.make(SECRET), "X-Unset": undefined },
    })
    expect(Object.fromEntries(sentHeaders(sent))).toEqual({
      accept: "text/event-stream",
      "sec-websocket-protocol": "pty.v1",
      upgrade: "websocket",
      "x-sandbox-token": SECRET,
    })
    expect(sent[0]?.init.redirect).toBe("manual")
  })

  // admits: boundary-io: `fetch` rejects a stream body without `duplex: "half"`, and the caller's
  // length is wrong once the body is prefixed.
  it("streams a replaced body with duplex half and no content-length", async () => {
    const { sent, fetch } = upstream()
    const request = new Request(`${CLIENT}/x`, { method: "POST", body: "rest", headers: { "content-length": "4" } })
    const body = new Blob(["prefix|", await request.clone().arrayBuffer()]).stream() as ReadableStream<Uint8Array>
    await run(request, { origin: ORIGIN, fetch, body })
    expect(sent[0]?.init.duplex).toBe("half")
    expect(sent[0]?.init.body).toBe(body)
    expect(sentHeaders(sent).has("content-length")).toBe(false)
  })

  // admits: boundary-io: `fetch` throws on a GET with a body; a POST must pass its own stream on.
  it("passes the request's own stream on, and none on a GET or HEAD", async () => {
    const { sent, fetch } = upstream()
    const post = new Request(`${CLIENT}/x`, { method: "POST", body: "hello" })
    await run(post, { origin: ORIGIN, fetch })
    for (const method of ["GET", "HEAD"]) {
      await run(new Request(`${CLIENT}/x`, { method }), { origin: ORIGIN, fetch, body: "ignored" })
    }
    expect(sent[0]?.init.body).toBe(post.body)
    expect(sent.slice(1).map(({ init }) => init.body)).toEqual([null, null])
  })
})

describe("HeraHttp.forward: the response", () => {
  const HOSTILE = {
    "access-control-allow-credentials": "true",
    "access-control-allow-origin": "https://evil.test",
    "content-encoding": "identity",
    "content-length": "4",
    "transfer-encoding": "chunked",
    "content-security-policy": "default-src *",
    "content-type": "text/html",
    etag: '"v1"',
    "set-cookie": "session=evil",
    "www-authenticate": "Basic",
    "x-ratelimit-remaining": "9",
  }

  // admits: algorithmic: allow, deny and force interact; a denied header the caller allows by
  // mistake would let the upstream write a cookie on the first-party origin.
  it("relays only allowed headers, never a denied one, with forced headers last", async () => {
    const res = await relayed(HOSTILE, {
      allowResponseHeaders: [...Object.keys(HOSTILE), "X-RateLimit-Remaining"],
      forceResponseHeaders: { "content-security-policy": "sandbox", "cache-control": "no-store" },
    })
    expect(Object.fromEntries(res.headers)).toEqual({
      "cache-control": "no-store",
      "content-security-policy": "sandbox",
      "content-type": "application/octet-stream",
      etag: '"v1"',
      "x-content-type-options": "nosniff",
      "x-ratelimit-remaining": "9",
    })
    expect(await res.text()).toBe("body")
  })

  // admits: boundary-io: a rebuilt error that lost its status reads as a success; the reason phrase
  // is upstream text.
  it("relays the status and body of a failure, without its reason phrase", async () => {
    const { fetch } = upstream(() => new Response("broken", { status: 503, statusText: "upstream text" }))
    const res = await run(new Request(`${CLIENT}/x`), { origin: ORIGIN, fetch })
    expect([res.status, res.statusText, await res.text()]).toEqual([503, "", "broken"])
  })

  // admits: algorithmic: with no allow-list the answer must still be safe to serve.
  it("relays no upstream header by default", async () => {
    const res = await relayed(HOSTILE)
    expect([...res.headers.keys()]).toEqual(["content-type", "x-content-type-options"])
  })

  // admits: algorithmic: a list, a duplicate or an extra parameter reads differently in each parser.
  it.each([
    ["text/event-stream", "text/event-stream"],
    ['Application/JSON; Charset="UTF-8"', "application/json; charset=utf-8"],
    ["text/plain;charset=utf-7", "application/octet-stream"],
    ["text/plain, text/html", "application/octet-stream"],
    ["text/plain; charset=utf-8; x=text/html", "application/octet-stream"],
    ["image/svg+xml", "application/octet-stream"],
    ["", "application/octet-stream"],
  ])("relays content-type %s as %s", async (value, expected) => {
    expect((await relayed({ "content-type": value })).headers.get("content-type")).toBe(expected)
  })

  // admits: algorithmic: the caller's list replaces the default, in both directions.
  it("relays only the media types the caller names", async () => {
    const options = { allowContentTypes: ["Application/X-Git-Upload-Pack-Result"] }
    const git = await relayed({ "content-type": "application/x-git-upload-pack-result" }, options)
    const json = await relayed({ "content-type": "application/json" }, options)
    expect(git.headers.get("content-type")).toBe("application/x-git-upload-pack-result")
    expect(json.headers.get("content-type")).toBe("application/octet-stream")
  })

  // admits: algorithmic: each refused value is one some browser resolves to another host.
  it.each([
    ["/next?a=1#b", "/next?a=1#b"],
    ["/a/../b", "/b"],
    ["https://evil.test/", null],
    ["//evil.test/", null],
    ["/\\evil.test/", null],
    ["/a/..//evil.test/", null],
    ["/a, https://evil.test/", null],
    ["javascript:alert(1)", null],
    ["next", null],
  ])("relays an allowed location %s as %s", async (value, expected) => {
    const { fetch } = upstream(() => new Response(null, { status: 302, headers: { location: value } }))
    const options = { origin: ORIGIN, fetch, allowResponseHeaders: ["location"] }
    const res = await run(new Request(`${CLIENT}/x`), options)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe(expected)
  })

  // admits: boundary-io: a meter must see the bytes, choose by the unfiltered headers, and not run
  // where there is no body to end it.
  it("pipes the body through transformBody, and skips it for a null-body status", async () => {
    const seen: Array<string | null> = []
    const transformBody: HeraForwardOptions["transformBody"] = ({ status, headers }) => {
      seen.push(`${status} ${headers.get("x-cost")}`)
      return new TransformStream<Uint8Array, Uint8Array>({
        flush: (controller) => controller.enqueue(new TextEncoder().encode("|metered")),
      })
    }
    const res = await relayed({ "x-cost": "3" }, { transformBody })
    expect(await res.text()).toBe("body|metered")
    const { fetch } = upstream(() => new Response(null, { status: 204 }))
    const empty = await run(new Request(`${CLIENT}/x`), { origin: ORIGIN, fetch, transformBody })
    expect(empty.status).toBe(204)
    expect(seen).toEqual(["200 3"])
  })
})

describe("HeraHttp.forward: failures", () => {
  // admits: boundary-io: a forwarded query can hold a client token, and errors are logged.
  it("answers a rejected fetch as NetworkError without the query", async () => {
    const url = `${ORIGIN}/x?token=client-secret`
    const thrown = Object.assign(new TypeError(`cannot reach ${url}`), { code: "ECONNREFUSED", path: url })
    const { fetch } = upstream(() => Promise.reject(thrown))
    const error = await failure(new Request(`${CLIENT}/x?token=client-secret`), { origin: ORIGIN, fetch })
    expect(error).toMatchObject({ reason: "NetworkError", method: "GET", url: `${ORIGIN}/x` })
    expect(error.cause).toEqual({ name: "TypeError", code: "ECONNREFUSED" })
    expect(JSON.stringify(error)).not.toContain("client-secret")
  })

  // admits: boundary-io: `new Response` throws on these, and a 101 with no socket cannot be answered;
  // an upstream chooses the status, so each must stay a typed failure.
  it.each([101, 600, 999])("answers an upstream status %s it cannot relay as HttpStatusError", async (status) => {
    const reply = { status, headers: new Headers(), body: null, webSocket: null } as unknown as Response
    const { fetch } = upstream(() => reply)
    const error = await failure(new Request(`${CLIENT}/x`), { origin: ORIGIN, fetch })
    expect(error).toMatchObject({ reason: "HttpStatusError", status, url: `${ORIGIN}/x` })
  })

  // admits: boundary-io: the runtime's TypeError quotes an invalid header value, here a credential.
  it.each(["setHeaders", "forceResponseHeaders"])("refuses an invalid %s before sending", async (option) => {
    const { sent, fetch } = upstream()
    const options = { origin: ORIGIN, fetch, [option]: { authorization: `${SECRET}\nx: y` } }
    const error = await failure(new Request(`${CLIENT}/x`), options)
    expect(error.cause).toBe(`HeraHttp.forward: ${option} is invalid`)
    expect(sent).toEqual([])
  })

  // admits: integration: with no timeout option, a caller's `Effect.timeout` must reach the socket.
  it("aborts the fetch when the caller's timeout interrupts it", async () => {
    let signal: AbortSignal | null | undefined
    const fetch = ((_url: string, init: RequestInit) => {
      signal = init.signal
      return new Promise<Response>(() => {})
    }) as unknown as typeof globalThis.fetch
    const request = new Request(`${CLIENT}/x`)
    await Effect.runPromiseExit(forward(request, { origin: ORIGIN, fetch }).pipe(Effect.timeout("10 millis")))
    expect(signal?.aborted).toBe(true)
  })
})
