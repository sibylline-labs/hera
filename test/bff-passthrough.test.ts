import { describe, expect, it } from "vitest"
import { type BffFetcher, Hera, type HeraBffPassthroughSpec } from "../src/index.js"
import { createHeraLogger } from "../src/core/logger/index.js"

function portal(
  answer: () => Response | Promise<Response>,
  overrides: Partial<HeraBffPassthroughSpec> = {}
) {
  const seen: Array<Request> = []
  const lines: Array<Record<string, unknown>> = []
  const binding: BffFetcher = {
    fetch: async (request) => {
      seen.push(request)
      return answer()
    },
  }
  const accounts = Hera.bffPassthrough({
    service: "acme-portal",
    binding,
    origin: "https://acme-accounts/",
    code: "accounts_unavailable",
    logger: createHeraLogger({
      service: "acme-portal",
      sink: (_line, entry) => lines.push({ ...entry }),
    }),
    ...overrides,
  })
  return { accounts, seen, lines }
}

const browser = (extra: Record<string, string> = {}) =>
  new Headers({
    cookie: "sid=abc",
    origin: "https://portal.example",
    authorization: "Bearer stray",
    "x-forwarded-for": "203.0.113.7",
    ...extra,
  })

const names = (request: Request | undefined) => [...(request?.headers.keys() ?? [])].sort()

describe("Hera.bffPassthrough", () => {
  // admits: boundary-io: a browser header that leaks upstream, or a cookie, origin or body that is lost, is run-time data at the Request boundary
  it("send crosses the allowed browser headers, the portal's own and the JSON body, and nothing else", async () => {
    const { accounts, seen } = portal(() => new Response("ok"))

    await accounts.send({
      method: "POST",
      path: "/v1/keys?x=1",
      incoming: browser(),
      headers: { "x-request-id": "req_1" },
      body: { name: "ci" },
    })

    const [sent] = seen
    expect(sent?.method).toBe("POST")
    expect(sent?.url).toBe("https://acme-accounts/v1/keys?x=1")
    expect(sent?.redirect).toBe("manual")
    expect(names(sent)).toEqual(["content-type", "cookie", "origin", "x-request-id"])
    expect(sent?.headers.get("cookie")).toBe("sid=abc")
    expect(sent?.headers.get("origin")).toBe("https://portal.example")
    expect(sent?.headers.get("content-type")).toBe("application/json")
    expect(await sent?.json()).toEqual({ name: "ci" })
  })

  // admits: algorithmic: the safe-method branch, and the portal's own header winning over it
  it("send keeps the browser's origin off a GET and a HEAD unless the portal sets one", async () => {
    const { accounts, seen } = portal(() => new Response(null))

    await accounts.send({ method: "GET", path: "/v1/me", incoming: browser() })
    await accounts.send({ method: "HEAD", path: "/v1/me", incoming: browser() })
    await accounts.send({
      method: "GET",
      path: "/v1/me",
      incoming: browser(),
      headers: { origin: "https://own.example", cookie: "sid=filtered" },
    })

    expect(seen.map((r) => [r.headers.get("cookie"), r.headers.get("origin")])).toEqual([
      ["sid=abc", null],
      ["sid=abc", null],
      ["sid=filtered", "https://own.example"],
    ])
  })

  // admits: boundary-io: a sign-in form that loses its query, its bytes or its content-type fails in the auth library, and no type sees it
  it("forward passes the browser's path, query, body and allowed headers", async () => {
    const { accounts, seen } = portal(() => new Response("ok"), {
      forwardHeaders: ["cookie", "origin", "Sec-Fetch-Site"],
    })

    await accounts.forward(
      new Request("https://portal.example/api/auth/sign-in/email?next=%2Fhome", {
        method: "POST",
        headers: browser({
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "same-origin",
        }),
        body: "email=a%40b.c",
      })
    )
    await accounts.forward(
      new Request("https://portal.example/api/auth/get-session", {
        headers: browser({ "content-type": "text/plain" }),
      })
    )

    const [post, get] = seen
    expect(post?.url).toBe("https://acme-accounts/api/auth/sign-in/email?next=%2Fhome")
    expect(names(post)).toEqual(["content-type", "cookie", "origin", "sec-fetch-site"])
    expect(post?.headers.get("content-type")).toBe("application/x-www-form-urlencoded")
    expect(await post?.text()).toBe("email=a%40b.c")
    expect(get?.method).toBe("GET")
    expect(names(get)).toEqual(["cookie", "origin"])
  })

  // admits: boundary-io: error text, a reset token in a path or a cookie reaching the reply or the log is run-time data
  it("answers 503 problem+json and logs the error's name only when unbound, rejected or unbuildable", async () => {
    const rejecting = () =>
      Promise.reject(new TypeError("connect to 10.0.0.7 failed for sid=abc"))
    const request = () =>
      new Request("https://portal.example/api/auth/reset-password/tok_live_1", { headers: browser() })
    const circular: Record<string, unknown> = {}
    circular.self = circular

    const unbound = portal(rejecting, { binding: undefined })
    const rejected = portal(rejecting)
    const unbuildable = portal(() => new Response("never"))
    const cases = [
      { ...unbound, reply: await unbound.accounts.forward(request(), { route: "/api/auth/*" }), error: "Unbound" },
      { ...rejected, reply: await rejected.accounts.forward(request(), { route: "/api/auth/*" }), error: "TypeError" },
      {
        ...unbuildable,
        reply: await unbuildable.accounts.send({ method: "POST", path: "/v1/keys", body: circular, route: "/api/auth/*" }),
        error: "TypeError",
      },
    ]

    for (const { reply, lines, error } of cases) {
      expect(reply.status).toBe(503)
      expect(reply.headers.get("content-type")).toContain("application/problem+json")
      const body = await reply.text()
      expect(JSON.parse(body)).toMatchObject({
        type: "urn:hera:error:accounts_unavailable",
        status: 503,
        code: "accounts_unavailable",
      })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatchObject({
        level: "error",
        event: "hera.bff.failed",
        code: "accounts_unavailable",
        route: "/api/auth/*",
        error,
      })
      const written = body + JSON.stringify(lines)
      for (const secret of ["10.0.0.7", "sid=abc", "tok_live_1", "reset-password"]) {
        expect(written).not.toContain(secret)
      }
    }
    expect(unbuildable.seen).toHaveLength(0)
  })

  // admits: algorithmic: the unbound code differs from the rejected one only when the portal names it, and a throwing logger keeps the answer
  it("answers unboundCode for a missing binding, even when the logger throws", async () => {
    const { accounts } = portal(() => new Response("never"), {
      binding: null,
      unboundCode: "gateway_unavailable",
      logger: {
        error: () => {
          throw new Error("sink down")
        },
      },
    })

    const reply = await accounts.send({ method: "GET", path: "/v1/me" })

    expect(reply.status).toBe(503)
    expect(await reply.json()).toMatchObject({ code: "gateway_unavailable" })
  })

  // admits: algorithmic: the status branch: a 5xx is logged and still answered as the same Response
  it("returns the upstream's own Response, and logs a 5xx by status", async () => {
    const failure = new Response("upstream said no", { status: 502 })
    const failing = portal(() => failure)
    const refusal = new Response("no", { status: 401 })
    const refusing = portal(() => refusal)

    expect(await failing.accounts.send({ method: "GET", path: "/v1/me?t=1" })).toBe(failure)
    expect(await refusing.accounts.send({ method: "GET", path: "/v1/me" })).toBe(refusal)

    expect(failing.lines).toHaveLength(1)
    expect(failing.lines[0]).toMatchObject({ event: "hera.bff.upstream_error", method: "GET", status: 502 })
    expect(JSON.stringify(failing.lines)).not.toContain("/v1/me")
    expect(refusing.lines).toHaveLength(0)
  })
})
