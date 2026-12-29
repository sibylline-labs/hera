import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Hera, HeraError, type HeraQueueBatchInput } from "../../src/index"
import {
  HeraV1,
  OPAQUE_HTTP_RAW_SRN,
  UNEXPECTED_RESPONSE,
  bffClient,
  cronResSrn,
  defineClient,
  defineDoor,
  defineEnvelope,
  defineObject,
  defineTransition,
  doorRouter,
  isCronResSrn,
  isPublicWebResSrn,
  isQueueResSrn,
  isValidSrnV1,
  parseObjSrn,
  parseSrnV1,
  queueClient,
  queueDoor,
  queueResSrn,
  resSrn,
  rpcBoundary,
  verifier,
  wireSrn,
  wrapOpaqueHttpRaw,
  type BffFetcher,
  type BffResult,
  type EnvelopeOf,
  type OpaqueHttpRaw,
  type QueueWireMessage,
  type StateOf,
  type TrustAnchorExpr,
} from "../../src/server/v1/index"

const Session = defineObject({
  id: "srn:obj:acme/session@1",
  states: {
    cookie: { kind: "entry" },
    presented: { kind: "entry" },
    ctx: { kind: "minted", owner: "srn:svc:acme-accounts" },
    "ctx-admin": {
      kind: "minted",
      owner: "srn:svc:acme-accounts",
      independent: true,
    },
  },
  order: ["ctx-admin", "ctx"],
  alias: { "ctx-admin": "Admin", ctx: "Member" },
  derived_from: ["srn:config:acme/session-ttl"],
})

const PortalMeSchema = Schema.Struct({
  orgId: Schema.String,
  email: Schema.String,
})

const PortalMe = defineObject({
  id: "srn:obj:acme/portal-me@1",
  states: {
    received: { kind: "entry", schema: PortalMeSchema },
  },
})

const EventObj = defineObject({
  id: "srn:obj:acme/event@1",
  states: {
    raw: { kind: "entry" },
    ingested: { kind: "minted", owner: "srn:svc:acme-events" },
    archived: { kind: "minted", owner: "srn:svc:acme-events", terminal: true },
  },
})

const PortalResultEnv = defineEnvelope({
  id: "srn:wire:acme/portal-result@1",
  refusals: [
    { code: "unauthorized", retryable: false },
    { code: "gateway_unavailable", retryable: true },
  ],
})

const EventEnv = defineEnvelope({
  id: "srn:wire:acme/event@1",
})

type SessionCookie = StateOf<typeof Session, "cookie", string>
type PresentedSession = StateOf<typeof Session, "presented", { readonly cookie: SessionCookie }>
type ProductCtx = StateOf<
  typeof Session,
  "ctx",
  { readonly orgId: string; readonly actorId: string }
>
type ReceivedPortalMe = StateOf<typeof PortalMe, "received">
type PortalResult<T> = EnvelopeOf<typeof PortalResultEnv, BffResult<T>>

describe("v1 SRN grammar (8 flat schemes with srn:wire:)", () => {
  // admits: algorithmic: validates length ceiling, forbidden characters, 2/3-segment res, wire vs legacy env rejection, and obj state formatting across branches
  it("parses all 8 flat schemes including srn:wire: and rejects legacy srn:env:, nested, and oversized SRNs", () => {
    expect(parseSrnV1("srn:svc:acme-api")).toEqual({
      raw: "srn:svc:acme-api",
      kind: "svc",
      owner: "acme-api",
      service: "acme-api",
    })
    expect(parseSrnV1("srn:door:acme-api/orders")).toEqual({
      raw: "srn:door:acme-api/orders",
      kind: "door",
      owner: "acme-api",
      service: "acme-api",
      door: "orders",
    })
    expect(parseSrnV1(resSrn("cloudflare", "do"))).toEqual({
      raw: "srn:res:cloudflare/do",
      kind: "res",
      owner: "cloudflare",
      provider: "cloudflare",
      resourceType: "do",
    })
    expect(parseSrnV1(cronResSrn("billing-meter"))).toEqual({
      raw: "srn:res:cloudflare/cron/billing-meter",
      kind: "res",
      owner: "cloudflare",
      provider: "cloudflare",
      resourceType: "cron",
      resourceId: "billing-meter",
    })
    expect(parseSrnV1(wireSrn("acme", "portal-result", "1"))).toEqual({
      raw: "srn:wire:acme/portal-result@1",
      kind: "wire",
      owner: "acme",
      name: "portal-result",
      version: "1",
    })
    expect(parseObjSrn(OPAQUE_HTTP_RAW_SRN)).toEqual({
      id: "srn:obj:http/raw@1",
      owner: "http",
      name: "raw",
      state: undefined,
      version: "1",
    })

    expect(isQueueResSrn(queueResSrn("events"))).toBe(true)
    expect(isCronResSrn(cronResSrn("billing-meter"))).toBe(true)
    expect(isCronResSrn("srn:res:cloudflare/alarm/heartbeat")).toBe(true)
    expect(isPublicWebResSrn("srn:res:public-web/http/link-preview")).toBe(true)

    // Legacy srn:env:, nested generic URIs, whitespace, bad version, and >256 chars fail closed.
    expect(isValidSrnV1("srn:env:acme/portal-result@1")).toBe(false)
    expect(isValidSrnV1("srn:obj:acme/Result<Session>@1")).toBe(false)
    expect(isValidSrnV1("srn:obj:acme/session@0")).toBe(false)
    expect(isValidSrnV1("srn:wire:acme/bad space@1")).toBe(false)
    expect(isValidSrnV1(`srn:svc:${"a".repeat(260)}`)).toBe(false)
  })
})

describe("HeraV1 descriptors & zero-overhead (d) => d helpers", () => {
  // admits: algorithmic: proves exact reference identity (d) => d on descriptor primitives and namespace parity
  it("preserves exact reference identity on defineDoor, defineClient, and defineTransition", () => {
    expect(HeraV1.defineObject).toBe(defineObject)
    expect(HeraV1.defineEnvelope).toBe(defineEnvelope)
    expect(HeraV1.defineTransition).toBe(defineTransition)
    expect(HeraV1.verifier).toBe(verifier)
    expect(HeraV1.defineDoor).toBe(defineDoor)
    expect(HeraV1.doorRouter).toBe(doorRouter)
    expect(HeraV1.queueDoor).toBe(queueDoor)
    expect(HeraV1.defineClient).toBe(defineClient)
    expect(HeraV1.bffClient).toBe(bffClient)
    expect(HeraV1.rpcBoundary).toBe(rpcBoundary)
    expect(HeraV1.queueClient).toBe(queueClient)

    const doorSpec = {
      door: "srn:door:acme-bus/stream",
      exposure: "public" as const,
      via: "ws" as const,
      accepts: [
        "srn:obj:acme-bus/WsLease#verified@1" as const,
        "srn:obj:acme-bus/ClientFrame#raw@1" as const,
      ],
      returns: ["srn:obj:acme-bus/ServerEvent#pushed@1" as const],
      envelope: "srn:wire:acme-bus/WsFrameEnvelope@1" as const,
      impact_floor: "U1" as const,
    }
    expect(defineDoor(doorSpec)).toBe(doorSpec)

    const clientSpec = {
      from: "srn:door:acme-proxy/ingress" as const,
      to: "srn:door:acme-upstream/verify" as const,
      via: "binding" as const,
      in: [OPAQUE_HTTP_RAW_SRN] as const,
      out: [OPAQUE_HTTP_RAW_SRN] as const,
    }
    expect(defineClient(clientSpec)).toBe(clientSpec)

    const transitionSpec = {
      name: "Cron.authorizeMeterBatch",
      from: ["srn:obj:acme-scheduler/CronTick#platform@1" as const],
      to: "srn:obj:acme-scheduler/MeterBatch#authorized@1" as const,
      anchor: {
        srn: cronResSrn("billing-meter"),
        probe: "infra:cron-trigger-bound",
        observed: true,
      },
    }
    expect(defineTransition(transitionSpec)).toBe(transitionSpec)

    const rawReq = new Request("https://proxy.example.test/v1/items")
    const brandedRaw: OpaqueHttpRaw<Request> = wrapOpaqueHttpRaw(rawReq)
    expect(brandedRaw).toBe(rawReq)
  })

  // admits: algorithmic: pins defineObject/defineEnvelope runtime guards, refusals freezing, and minted wrap rejection
  it("formats state SRNs, freezes object/envelope descriptors with refusals, and blocks runtime minted wrap", () => {
    expect(Session.id).toBe("srn:obj:acme/session@1")
    expect(Session.srn("cookie")).toBe("srn:obj:acme/session#cookie@1")
    expect(Session.srn("ctx-admin")).toBe("srn:obj:acme/session#ctx-admin@1")
    expect(EventObj.states.archived.terminal).toBe(true)
    expect(Object.isFrozen(Session)).toBe(true)
    expect(Object.isFrozen(Session.states)).toBe(true)
    expect(Object.isFrozen(Session.order)).toBe(true)
    expect(Object.isFrozen(PortalResultEnv)).toBe(true)
    expect(Object.isFrozen(PortalResultEnv.refusals)).toBe(true)
    expect(PortalResultEnv.refusals).toEqual([
      { code: "unauthorized", retryable: false },
      { code: "gateway_unavailable", retryable: true },
    ])

    const cookie: SessionCookie = Session.wrap("cookie", "sid=valid_123")
    expect(cookie).toBe("sid=valid_123")

    expect(() =>
      Session.wrap("ctx" as never, { orgId: "org_1", actorId: "usr_1" } as never)
    ).toThrow(/minted state "ctx"/)

    expect(() =>
      defineEnvelope({
        id: "srn:env:acme/legacy@1" as never,
      })
    ).toThrow(/srn:wire:/)

    expect(() =>
      defineEnvelope({
        id: "srn:wire:acme/bad-refusal@1",
        refusals: [{ code: "   " }],
      })
    ).toThrow(/refusal code must be non-empty/)

    expect(() =>
      defineObject({
        id: "srn:obj:acme/pair-order@1",
        states: { admin: { kind: "minted", owner: "acme-auth" }, member: { kind: "entry" } },
        order: [["admin", "member"]],
      })
    ).not.toThrow()
  })
})

describe("verifier transitions", () => {
  const sessionAnchor: TrustAnchorExpr = {
    anyOf: [
      { srn: "srn:secret:acme/session-signing-key", env: "prod" },
      {
        allOf: [
          {
            srn: "srn:res:idp/jwks/default",
            probe: "https://idp.example.test/.well-known/jwks.json",
            env: "prod",
          },
          "srn:secret:acme/oauth-client-secret",
        ],
      },
    ],
  }

  const verifySession = verifier(
    {
      name: "Accounts.verifySession",
      from: [Session.srn("presented")],
      to: Session.srn("ctx"),
      anchor: sessionAnchor,
      env: "prod",
    },
    (input: PresentedSession) => {
      if (input.cookie === "sid=crash") {
        throw new Error("secret database connection string leaked")
      }
      if (!input.cookie.startsWith("sid=valid_")) {
        return Effect.fail(HeraError.unauthorized("Invalid session", { code: "invalid_session" }))
      }
      return Effect.succeed({ orgId: "org_01J", actorId: "usr_01J" })
    }
  )

  // admits: integration: proves verifier mints branded ProductCtx, preserves typed refusals, and sanitizes defects
  it("mints PresentedSession into ProductCtx, preserves typed refusals, and fails closed on defects", async () => {
    expect(Object.isFrozen(verifySession.transition)).toBe(true)
    expect(Object.isFrozen(verifySession.transition.anchor)).toBe(true)

    const validPresented = Session.wrap("presented", {
      cookie: Session.wrap("cookie", "sid=valid_abc"),
    })
    const ctx: ProductCtx = await Effect.runPromise(verifySession(validPresented))
    expect(ctx).toEqual({ orgId: "org_01J", actorId: "usr_01J" })

    const invalidPresented = Session.wrap("presented", {
      cookie: Session.wrap("cookie", "sid=expired"),
    })
    const refusedExit = await Effect.runPromiseExit(verifySession(invalidPresented))
    expect(Exit.isFailure(refusedExit)).toBe(true)
    if (Exit.isFailure(refusedExit)) {
      const err = Option.getOrThrow(Cause.findErrorOption(refusedExit.cause))
      expect(HeraError.is(err)).toBe(true)
      expect(err.httpStatus).toBe(401)
      expect(err.code).toBe("invalid_session")
    }

    const crashPresented = Session.wrap("presented", {
      cookie: Session.wrap("cookie", "sid=crash"),
    })
    const defectExit = await Effect.runPromiseExit(verifySession(crashPresented))
    expect(Exit.isFailure(defectExit)).toBe(true)
    if (Exit.isFailure(defectExit)) {
      const err = Option.getOrThrow(Cause.findErrorOption(defectExit.cause))
      expect(HeraError.is(err)).toBe(true)
      expect(err.httpStatus).toBe(503)
      expect(err.code).toBe("internal_unavailable")
      expect(err.fields?.defect).toBe("Error")
      expect(JSON.stringify(err.toProblemDetails())).not.toContain("secret database")
    }

    expect(() =>
      verifier(
        {
          name: "Bad.unprobed",
          from: [Session.srn("presented")],
          to: Session.srn("ctx"),
          anchor: { srn: "srn:res:idp/jwks/main", probe: "   " },
        },
        () => Effect.succeed({})
      )
    ).toThrow(/non-empty probe/)
  })
})

describe("doorRouter", () => {
  // admits: integration: verifies doorRouter combines defineDoor metadata with Hera.router dispatch and 404/405 responses
  it("binds a frozen DoorSpec to Hera routes and dispatches 200/404/405", async () => {
    const portalDoor = defineDoor({
      door: "srn:door:acme-gateway/portal",
      exposure: "public",
      via: "https",
      accepts: [Session.srn("cookie")],
      returns: [PortalMe.srn("received")],
      envelope: PortalResultEnv.id,
      guards: ["origin-check", "srn:flag:acme/portal"],
      impact_floor: "U1",
    })

    const meRoute = Hera.publicRoute({
      name: "Portal.me",
      method: "GET",
      path: "/me",
      service: "acme-gateway",
      handler: () => Effect.succeed({ orgId: "org_01J", email: "user@example.test" }),
    })

    const app = doorRouter(portalDoor, [meRoute], { prefix: "/v1/portal" })
    expect(app.door).toEqual(portalDoor)
    expect(Object.isFrozen(app.door)).toBe(true)

    const okRes = await app(new Request("https://api.example.test/v1/portal/me"))
    expect(okRes.status).toBe(200)
    expect((await okRes.json()) as { orgId: string }).toMatchObject({ orgId: "org_01J" })

    const notFound = await app(new Request("https://api.example.test/v1/portal/nope"))
    expect(notFound.status).toBe(404)

    const wrongMethod = await app(
      new Request("https://api.example.test/v1/portal/me", { method: "DELETE" })
    )
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get("allow")).toBe("GET")
  })
})

describe("bffClient (sync BFF & cast-free envelope forms)", () => {
  // admits: boundary-io: exercises bffClient header forwarding, Schema decode, problem+json refusal, rejected fetch 503, missing binding 503, and cast-free envelope forms
  it("handles success decode, header forwarding, refusals, 503 failures, and cast-free phantom envelope", async () => {
    const captured: Array<{
      readonly method: string
      readonly url: string
      readonly headers: Record<string, string>
      readonly body: string | null
    }> = []
    const transportErrors: Array<{
      readonly path: string
      readonly method: string
      readonly errorName: string
    }> = []
    const upstreamErrors: Array<{
      readonly path: string
      readonly method: string
      readonly status: number
    }> = []

    let currentBinding: BffFetcher | undefined = {
      fetch: async (request: Request) => {
        const headers: Record<string, string> = {}
        request.headers.forEach((value, key) => {
          headers[key] = value
        })
        const body = request.body === null ? null : await request.text()
        captured.push({ method: request.method, url: request.url, headers, body })

        const pathname = new URL(request.url).pathname
        if (pathname === "/v1/portal/me") {
          return new Response(JSON.stringify({ orgId: "org_01J", email: "user@example.test" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        if (pathname === "/v1/portal/bad-shape") {
          return new Response(JSON.stringify({ orgId: 999 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        if (pathname === "/v1/portal/org/switch") {
          return new Response(
            JSON.stringify({
              type: "urn:hera:error:conflict",
              title: "Conflict",
              status: 409,
              code: "conflict",
              reason: "org_switch_locked",
              detail: "Organization switch is temporarily locked",
            }),
            { status: 409, headers: { "content-type": "application/problem+json" } }
          )
        }
        if (pathname === "/v1/portal/upstream-500") {
          return new Response(JSON.stringify({ error: { code: "accounts_unavailable" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          })
        }
        if (pathname === "/v1/portal/reject") {
          throw new Error("Network connection lost: internal-token-xyz")
        }
        return new Response("not json", { status: 502 })
      },
    }

    // Form A: curried phantom envelope — omits runtime `envelope` cleanly, zero casts.
    const phantomGateway = bffClient<typeof PortalResultEnv>()({
      from: "srn:door:acme-dash/app",
      to: "srn:door:acme-gateway/portal",
      baseUrl: "https://acme-gateway",
      clientIpHeader: "x-acme-client-ip",
      transformCookie: (raw) =>
        raw
          .split(";")
          .map((p) => p.trim())
          .filter((p) => p.startsWith("sid="))
          .join("; "),
      getBinding: () => currentBinding,
      getContext: () => ({
        cookie: "sid=abc; analytics=drop_me",
        origin: "https://dash.example.test",
        clientIp: "203.0.113.10",
        userAgent: "dash-bff/1.0",
        requestId: "req_01J",
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        baggage: "env=prod",
      }),
      onTransportError: (info) => transportErrors.push(info),
      onUpstreamError: (info) => upstreamErrors.push(info),
      calls: (send) => ({
        getMe: (): Effect.Effect<PortalResult<{ readonly orgId: string; readonly email: string }>> =>
          send({ method: "GET", path: "/v1/portal/me" }, PortalMeSchema),
        getBadShape: () => send({ method: "GET", path: "/v1/portal/bad-shape" }, PortalMeSchema),
        switchOrg: (orgId: string) =>
          send(
            { method: "POST", path: "/v1/portal/org/switch", body: { orgId } },
            (raw) =>
              typeof raw === "object" && raw !== null && "orgId" in raw
                ? { orgId: String((raw as { orgId: unknown }).orgId) }
                : null
          ),
        triggerReject: () => send({ method: "GET", path: "/v1/portal/reject?secret=1" }),
        triggerUpstream500: () => send({ method: "GET", path: "/v1/portal/upstream-500" }),
      }),
    })

    expect(Object.isFrozen(phantomGateway.client)).toBe(true)
    expect(phantomGateway.client.envelope).toBeUndefined()

    // Form B: single-call omitting runtime `envelope` with per-call `send<T, Env>` — zero casts.
    const singleCallGateway = bffClient({
      from: "srn:door:acme-dash/app",
      to: "srn:door:acme-gateway/portal",
      baseUrl: "https://acme-gateway",
      getBinding: () => currentBinding,
      calls: (send) => ({
        me: (session: SessionCookie): Effect.Effect<PortalResult<ReceivedPortalMe>> =>
          send<ReceivedPortalMe, typeof PortalResultEnv>({
            method: "GET",
            path: "/v1/portal/me",
            cookie: session,
          }),
      }),
    })
    expect(singleCallGateway.client.envelope).toBeUndefined()

    const meResult: PortalResult<{ readonly orgId: string; readonly email: string }> =
      await Effect.runPromise(phantomGateway.getMe())
    expect(meResult).toEqual({
      ok: true,
      value: { orgId: "org_01J", email: "user@example.test" },
    })
    expect(captured[0]?.headers["cookie"]).toBe("sid=abc")
    expect(captured[0]?.headers["origin"]).toBeUndefined()
    expect(captured[0]?.headers["x-acme-client-ip"]).toBe("203.0.113.10")
    expect(captured[0]?.headers["x-request-id"]).toBe("req_01J")
    expect(captured[0]?.headers["baggage"]).toBe("env=prod")

    const singleMe: PortalResult<ReceivedPortalMe> = await Effect.runPromise(
      singleCallGateway.me(Session.wrap("cookie", "sid=direct"))
    )
    expect(singleMe).toEqual({
      ok: true,
      value: { orgId: "org_01J", email: "user@example.test" },
    })

    const switchResult = await Effect.runPromise(phantomGateway.calls.switchOrg("org_02"))
    expect(switchResult).toEqual({
      ok: false,
      status: 409,
      code: "conflict",
      reason: "org_switch_locked",
      detail: "Organization switch is temporarily locked",
    })
    expect(captured[2]?.headers["origin"]).toBe("https://dash.example.test")
    expect(captured[2]?.headers["content-type"]).toBe("application/json")

    const badShape = await Effect.runPromise(phantomGateway.getBadShape())
    expect(badShape).toEqual({ ok: false, status: 200, code: UNEXPECTED_RESPONSE })

    const upstream503 = await Effect.runPromise(phantomGateway.triggerUpstream500())
    expect(upstream503).toEqual({ ok: false, status: 503, code: "accounts_unavailable" })
    expect(upstreamErrors).toEqual([
      { path: "/v1/portal/upstream-500", method: "GET", status: 503 },
    ])

    const rejected = await Effect.runPromise(phantomGateway.triggerReject())
    expect(rejected).toEqual({ ok: false, status: 503, code: "gateway_unavailable" })
    expect(transportErrors).toEqual([
      { path: "/v1/portal/reject", method: "GET", errorName: "Error" },
    ])

    currentBinding = undefined
    const unbound = await Effect.runPromise(phantomGateway.getMe())
    expect(unbound).toEqual({ ok: false, status: 503, code: "gateway_unbound" })
  })

  // admits: boundary-io: verifies envelope-less bffClient, CR/LF baggage stripping, branded cookie, and 204 decode
  it("supports envelope-less bffClient, drops invalid baggage, and handles 204 responses", async () => {
    const seenHeaders: Array<Record<string, string>> = []
    const client = bffClient({
      to: "srn:svc:acme-gateway",
      getBinding: () => ({
        fetch: async (req: Request) => {
          const h: Record<string, string> = {}
          req.headers.forEach((v, k) => {
            h[k] = v
          })
          seenHeaders.push(h)
          return new Response(null, { status: 204 })
        },
      }),
    })

    const cookie: SessionCookie = Session.wrap("cookie", "sid=from_brand")
    const res: BffResult<unknown> = await Effect.runPromise(
      client.send({
        method: "DELETE",
        path: "/v1/portal/session",
        cookie,
        baggage: "evil=1\r\nX-Injected: yes",
      })
    )
    expect(res).toEqual({ ok: true, value: undefined })
    expect(seenHeaders[0]?.["cookie"]).toBe("sid=from_brand")
    expect(seenHeaders[0]?.["baggage"]).toBeUndefined()
  })
})

describe("rpcBoundary", () => {
  // admits: integration: proves rpcBoundary attaches frozen ClientSpec while delegating typed RPC calls and error mapping to Hera.rpcClient
  it("wraps a Service Binding with frozen ClientSpec and typed Effect RPC calls", async () => {
    const binding = {
      resolveSession: async (cookie: string) =>
        cookie === "sid=good"
          ? { ok: true as const, value: { orgId: "org_01J", actorId: "usr_01J" } }
          : {
              ok: false as const,
              status: 401 as const,
              code: "invalid_session" as const,
              error: "invalid_session" as const,
              message: "Invalid or expired session",
            },
      explode: async (): Promise<{ ok: true; value: string }> => {
        throw new Error("worker crash")
      },
    }

    const accounts = rpcBoundary(
      {
        from: "srn:door:acme-gateway/portal",
        to: "srn:svc:acme-accounts",
        via: "binding",
        guards: ["session-cookie"],
        pin: "a1b2c3d",
      },
      () => binding
    )

    expect(Object.isFrozen(accounts.client)).toBe(true)
    expect(accounts.client.to).toBe("srn:svc:acme-accounts")
    expect(accounts.client.pin).toBe("a1b2c3d")

    const ok = await Effect.runPromise(accounts.resolveSession("sid=good"))
    expect(ok).toEqual({ orgId: "org_01J", actorId: "usr_01J" })

    const refused = await Effect.runPromiseExit(accounts.resolveSession("sid=bad"))
    expect(Exit.isFailure(refused)).toBe(true)
    if (Exit.isFailure(refused)) {
      const err = Option.getOrThrow(Cause.findErrorOption(refused.cause))
      expect(err.httpStatus).toBe(401)
      expect(err.code).toBe("invalid_session")
    }

    const transportFail = await Effect.runPromiseExit(accounts.explode())
    expect(Exit.isFailure(transportFail)).toBe(true)
    if (Exit.isFailure(transportFail)) {
      const err = Option.getOrThrow(Cause.findErrorOption(transportFail.cause))
      expect(err.httpStatus).toBe(503)
      expect(err.code).toBe("acme_accounts_unavailable")
    }
  })
})

describe("queueClient -> queueDoor round-trip", () => {
  const EventPayloadSchema = Schema.Struct({
    eventId: Schema.String,
    orgId: Schema.String,
  })

  const eventsOut = queueClient(
    defineClient({
      from: "srn:svc:acme-gateway",
      to: "srn:res:cloudflare/queue/events",
      via: "queue:push",
      envelope: EventEnv,
      in: [EventObj.srn("ingested")],
    })
  )

  // admits: integration: proves queueClient enforces srn:wire: envelope and declared ObjSrn and round-trips into queueDoor with fail-closed settlement
  it("enforces declared object SRNs and srn:wire: envelopes on round-trip into queueDoor", async () => {
    const queued: Array<QueueWireMessage> = []
    const mockQueue = {
      send: async (msg: QueueWireMessage) => {
        queued.push(msg)
      },
    }

    await Effect.runPromise(
      eventsOut.send(mockQueue, EventObj.srn("ingested"), {
        eventId: "ev_1",
        orgId: "org_01J",
      })
    )
    expect(queued).toEqual([
      {
        obj: "srn:obj:acme/event#ingested@1",
        envelope: "srn:wire:acme/event@1",
        payload: { eventId: "ev_1", orgId: "org_01J" },
      },
    ])

    // Fail-closed runtime rejection on undeclared object SRN
    const undeclaredExit = await Effect.runPromiseExit(
      eventsOut.send(
        mockQueue,
        EventObj.srn("archived") as never,
        { eventId: "ev_2", orgId: "org_01J" }
      )
    )
    expect(Exit.isFailure(undeclaredExit)).toBe(true)
    expect(queued).toHaveLength(1)

    // Matching minted state passes cleanly
    const rawEvent = EventObj.wrap("raw", { eventId: "ev_3", orgId: "org_01J" })
    const mintEvent = verifier(
      {
        name: "Events.ingest",
        from: [EventObj.srn("raw")],
        to: EventObj.srn("ingested"),
        anchor: "srn:secret:acme/events-key",
      },
      (raw: StateOf<typeof EventObj, "raw", { readonly eventId: string; readonly orgId: string }>) =>
        Effect.succeed({ eventId: raw.eventId, orgId: raw.orgId })
    )
    const mintedEvent = await Effect.runPromise(mintEvent(rawEvent))
    await Effect.runPromise(eventsOut.send(mockQueue, EventObj.srn("ingested"), mintedEvent))
    expect(queued).toHaveLength(2)

    const handled: Array<{ readonly obj: string | undefined; readonly eventId: string }> = []
    const eventsIn = queueDoor({
      door: defineDoor({
        door: "events-consumer",
        exposure: "queue",
        from: "srn:res:cloudflare/queue/events",
        via: "queue:pull",
        accepts: [EventObj.srn("ingested")],
        envelope: EventEnv.id,
        dead_letter_queue: "srn:res:cloudflare/queue/events-dlq",
      }),
      decode: EventPayloadSchema,
      handle: (msg) =>
        Effect.sync(() => {
          handled.push({ obj: msg.obj, eventId: msg.body.eventId })
        }),
    })

    const settled: Array<string> = []
    const batch: HeraQueueBatchInput = {
      queue: "events",
      messages: queued.map((body, idx) => ({
        id: `m_${idx}`,
        timestamp: new Date(1_700_000_000_000),
        attempts: 1,
        body,
      })),
      ackAll: () => void settled.push("ack"),
      retryAll: () => void settled.push("retry"),
    }

    await eventsIn(batch, {})
    expect(settled).toEqual(["ack"])
    expect(handled).toEqual([
      { obj: "srn:obj:acme/event#ingested@1", eventId: "ev_1" },
      { obj: "srn:obj:acme/event#ingested@1", eventId: "ev_3" },
    ])

    // Fail-closed: undeclared object SRN retries
    const badObjSettled: Array<string> = []
    await eventsIn(
      {
        queue: "events",
        messages: [
          {
            id: "m_bad_obj",
            timestamp: new Date(1_700_000_000_000),
            attempts: 1,
            body: {
              obj: EventObj.srn("archived"),
              envelope: EventEnv.id,
              payload: { eventId: "ev_9", orgId: "org_01J" },
            },
          },
        ],
        ackAll: () => void badObjSettled.push("ack"),
        retryAll: () => void badObjSettled.push("retry"),
      },
      {}
    )
    expect(badObjSettled).toEqual(["retry"])

    // Fail-closed: missing or mismatched srn:wire: envelope retries
    for (const badEnv of [undefined, PortalResultEnv.id]) {
      const envSettled: Array<string> = []
      await eventsIn(
        {
          queue: "events",
          messages: [
            {
              id: "m_bad_env",
              timestamp: new Date(1_700_000_000_000),
              attempts: 1,
              body: {
                obj: EventObj.srn("ingested"),
                ...(badEnv === undefined ? {} : { envelope: badEnv }),
                payload: { eventId: "ev_10", orgId: "org_01J" },
              },
            },
          ],
          ackAll: () => void envSettled.push("ack"),
          retryAll: () => void envSettled.push("retry"),
        },
        {}
      )
      expect(envSettled).toEqual(["retry"])
    }

    // Explicit onInvalid + custom sync decoder acks cleanly; handler defect retries
    const invalids: Array<string> = []
    const customDoor = queueDoor({
      door: defineDoor({
        door: "events-custom",
        exposure: "queue",
        via: "queue:pull",
        accepts: [EventObj.srn("ingested")],
      }),
      decode: (raw: unknown) =>
        typeof raw === "object" && raw !== null && "eventId" in raw
          ? { eventId: String((raw as { eventId: unknown }).eventId) }
          : null,
      onInvalid: (inv) => Effect.sync(() => void invalids.push(`${inv.id}:${inv.reason}`)),
      handle: (msg) =>
        msg.body.eventId === "boom" ? Effect.die(new Error("unexpected crash")) : Effect.void,
    })

    const customSettled: Array<string> = []
    await customDoor(
      {
        queue: "events",
        messages: [
          {
            id: "m_inv",
            timestamp: new Date(1_700_000_000_000),
            attempts: 1,
            body: { obj: EventObj.srn("ingested"), payload: "not-an-object" },
          },
        ],
        ackAll: () => void customSettled.push("ack"),
        retryAll: () => void customSettled.push("retry"),
      },
      {}
    )
    expect(customSettled).toEqual(["ack"])
    expect(invalids).toEqual(["m_inv:decode_failed"])

    const defectSettled: Array<string> = []
    await customDoor(
      {
        queue: "events",
        messages: [
          {
            id: "m_boom",
            timestamp: new Date(1_700_000_000_000),
            attempts: 1,
            body: { obj: EventObj.srn("ingested"), payload: { eventId: "boom" } },
          },
        ],
        ackAll: () => void defectSettled.push("ack"),
        retryAll: () => void defectSettled.push("retry"),
      },
      {}
    )
    expect(defectSettled).toEqual(["retry"])
  })
})
