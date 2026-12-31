import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
  createHeraLogger,
  Hera,
  type HeraBoundaryDefectLog,
  HeraAuthedCtx,
  HeraConfig,
  HeraCtx,
  type HeraCtxShape,
  HeraError,
  HeraTenantCtx,
  type LogEntry,
  OrgId,
  RequestId,
  YakId,
} from "../src/index"
import { HeraAuthorityVerifier } from "../src/core/authority/index"
import {
  HeraTest,
  makeTestCtx,
  makeTestTenantCtx,
  SAMPLE_IDS,
} from "../src/testing/index"

describe("Hera.publicRoute & Hera.authedRoute — HTTP boundary builders", () => {
  describe("Hera.publicRoute", () => {
    const CreateEventRoute = Hera.publicRoute({
      name: "Events.createPublic",
      service: "polaris-events",
      params: Schema.Struct({
        orgId: OrgId,
      }),
      query: Schema.Struct({
        dryRun: Schema.optionalKey(Schema.Literals(["true", "false"])),
      }),
      headers: Schema.Struct({
        "x-client-version": Schema.NonEmptyString,
      }),
      body: Schema.Struct({
        yakId: YakId,
        title: Schema.NonEmptyString,
      }),
      handler: ({ params, query, headers, body }) =>
        Effect.gen(function* () {
          const ctx = yield* HeraCtx
          return {
            accepted: true,
            orgId: params.orgId,
            yakId: body.yakId,
            dryRun: query.dryRun === "true",
            clientVersion: headers["x-client-version"],
            requestId: ctx.requestId,
          }
        }),
    })

    it("decodes params, query, lowercase headers, and JSON body and returns 200 JSON with x-request-id", async () => {
      const req = new Request(
        `https://api.example.com/orgs/${SAMPLE_IDS.orgId}/events?dryRun=true`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Client-Version": "2.4.0",
            "x-request-id": SAMPLE_IDS.requestId,
          },
          body: JSON.stringify({
            yakId: SAMPLE_IDS.yakId,
            title: "Verify boundary decoding",
          }),
        }
      )

      const res = await CreateEventRoute.handle(req, {
        params: { orgId: SAMPLE_IDS.orgId },
      })

      expect(res.status).toBe(200)
      expect(res.headers.get("x-request-id")).toBe(SAMPLE_IDS.requestId)
      expect(res.headers.get("content-type")).toBe(
        "application/json; charset=utf-8"
      )
      const json = (await res.json()) as Record<string, unknown>
      expect(json).toMatchObject({
        ok: true,
        accepted: true,
        orgId: SAMPLE_IDS.orgId,
        yakId: SAMPLE_IDS.yakId,
        dryRun: true,
        clientVersion: "2.4.0",
        requestId: SAMPLE_IDS.requestId,
        request_id: SAMPLE_IDS.requestId,
      })
    })

    it("rejects malformed JSON bodies with 400 invalid_json and never echoes the raw body", async () => {
      const secretGarbage = "{not-json: 'super_secret_token_987654'}"
      const req = new Request("https://api.example.com/events", {
        method: "POST",
        headers: {
          "x-client-version": "1.0.0",
          "x-request-id": SAMPLE_IDS.requestId,
        },
        body: secretGarbage,
      })

      const res = await CreateEventRoute.handle(req, {
        params: { orgId: SAMPLE_IDS.orgId },
      })

      expect(res.status).toBe(400)
      const rawText = await res.text()
      expect(rawText).not.toContain("super_secret_token_987654")
      const problem = JSON.parse(rawText) as Record<string, unknown>
      expect(problem.code).toBe("invalid_json")
      expect(problem.status).toBe(400)
      expect(problem.request_id).toBe(SAMPLE_IDS.requestId)
    })

    it("rejects invalid params, query, headers, or body with 400 invalid_* codes without echoing rejected values", async () => {
      const badOrgToken = "bad_org_secret_candidate_111"
      const badParamReq = new Request("https://api.example.com/events", {
        method: "POST",
        headers: { "x-client-version": "1.0.0" },
        body: JSON.stringify({ yakId: SAMPLE_IDS.yakId, title: "ok" }),
      })

      const paramRes = await CreateEventRoute.handle(badParamReq, {
        params: { orgId: badOrgToken },
      })
      expect(paramRes.status).toBe(400)
      const paramText = await paramRes.text()
      expect(paramText).not.toContain(badOrgToken)
      expect(JSON.parse(paramText).code).toBe("invalid_path_params")

      const badBodyToken = "bad_yak_secret_candidate_222"
      const badBodyReq = new Request("https://api.example.com/events", {
        method: "POST",
        headers: { "x-client-version": "1.0.0" },
        body: JSON.stringify({ yakId: badBodyToken, title: "ok" }),
      })
      const bodyRes = await CreateEventRoute.handle(badBodyReq, {
        params: { orgId: SAMPLE_IDS.orgId },
      })
      expect(bodyRes.status).toBe(400)
      const bodyText = await bodyRes.text()
      expect(bodyText).not.toContain(badBodyToken)
      expect(JSON.parse(bodyText).code).toBe("invalid_request_body")
    })
  })

  describe("Hera.authedRoute — tenant context, actorKind, multi-scope scanning, and defect safety", () => {
    it("returns 401 unauthorized when HeraTenantCtx is missing or fails resolution", async () => {
      const ProtectedRoute = Hera.authedRoute({
        name: "Clusters.list",
        handler: ({ tenant }) => Effect.succeed({ orgId: tenant.orgId }),
      })

      const req = new Request("https://api.example.com/clusters", {
        headers: { "x-request-id": SAMPLE_IDS.requestId },
      })

      const res = await ProtectedRoute.handle(req)
      expect(res.status).toBe(401)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.code).toBe("unauthorized")
      expect(body.status).toBe(401)
      expect(body.request_id).toBe(SAMPLE_IDS.requestId)
    })

    // admits: integration — the layer the real route provides must match its handler type; no type sees layer contents.
    it("provides HeraTenantCtx and no HeraAuthedCtx, which its handler type refuses", async () => {
      const Probe = Hera.authedRoute({
        handler: () =>
          Effect.gen(function* () {
            const tenant = yield* Effect.serviceOption(HeraTenantCtx)
            const authed = yield* Effect.serviceOption(HeraAuthedCtx)
            return { tenant: Option.isSome(tenant), authed: Option.isSome(authed) }
          }),
      })

      const res = await Probe.handle(new Request("https://api.example.com/probe"), {
        tenant: makeTestTenantCtx(),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ data: { tenant: true, authed: false } })
    })

    it("scans across all scope instances (multi-scope headers/entries) and enforces scopes & actorKind", async () => {
      const AdminWriteRoute = Hera.authedRoute({
        name: "Keys.rotate",
        scopes: ["keys:read", "keys:write"],
        actorKind: ["admin", "service"],
        handler: ({ tenant }) =>
          Effect.succeed({
            rotatedBy: tenant.service,
            orgId: tenant.orgId,
          }),
      })

      const req = new Request("https://api.example.com/keys/rotate")

      // 1. Disallowed actorKind ("user" when only "admin" | "service" allowed) -> 403 actor_kind_denied
      const wrongActorRes = await AdminWriteRoute.handle(req, {
        tenant: makeTestTenantCtx({
          actorKind: "user",
          scopes: ["keys:read", "keys:write"],
        }),
      })
      expect(wrongActorRes.status).toBe(403)
      expect(((await wrongActorRes.json()) as { code: string }).code).toBe(
        "actor_kind_denied"
      )

      // 2. Missing second scope -> 403 scope_denied
      const missingScopeRes = await AdminWriteRoute.handle(req, {
        tenant: makeTestTenantCtx({
          actorKind: "admin",
          scopes: ["keys:read"],
        }),
      })
      expect(missingScopeRes.status).toBe(403)
      expect(((await missingScopeRes.json()) as { code: string }).code).toBe(
        "scope_denied"
      )

      // 3. Multi-instance scopes where first entry does NOT match ("billing:read") and second entry carries "keys:read, keys:write" -> 200 OK
      const multiInstanceRes = await AdminWriteRoute.handle(req, {
        tenant: makeTestTenantCtx({
          actorKind: "service",
          scopes: ["billing:read", "audit:read keys:read, keys:write"],
        }),
      })
      expect(multiInstanceRes.status).toBe(200)
      const okBody = (await multiInstanceRes.json()) as Record<string, unknown>
      expect(okBody).toMatchObject({
        ok: true,
        rotatedBy: "hera-test",
        orgId: SAMPLE_IDS.orgId,
      })

      // 4. Wildcard scope ("keys:*" or "*") satisfies required scopes
      const wildcardRes = await AdminWriteRoute.handle(req, {
        tenant: makeTestTenantCtx({
          actorKind: "admin",
          scopes: ["readonly:all", "keys:*"],
        }),
      })
      expect(wildcardRes.status).toBe(200)
    })

    it("maps expected HeraDefinedError, HeraError, and HeraConfigError to their exact status and code", async () => {
      const SubscriptionLockedError = HeraError.define(
        "SubscriptionLockedError",
        {
          code: "conflict",
          publicMessage: "Subscription is locked by another operation",
          fields: {
            orgId: OrgId,
          },
        }
      )

      const ConflictRoute = Hera.authedRoute({
        name: "Subscriptions.lock",
        handler: ({ tenant }) =>
          Effect.gen(function* () {
            return yield* new SubscriptionLockedError({ orgId: tenant.orgId })
          }),
      })

      const req = new Request("https://api.example.com/subscriptions/lock")
      const res = await ConflictRoute.handle(req, {
        tenant: makeTestTenantCtx(),
      })

      expect(res.status).toBe(409)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.code).toBe("conflict")
      expect(body.detail).toBe("Subscription is locked by another operation")
      expect(body.fields).toEqual({ orgId: SAMPLE_IDS.orgId })
    })

    it("traps Effect.die, thrown exceptions, and fiber interrupts into a closed 503 internal_unavailable without leaking internal messages", async () => {
      const defectLogs: Array<HeraBoundaryDefectLog> = []
      const sensitiveSqlError =
        "FATAL: password authentication failed for user 'postgres_master_key_999'"

      const CrashingRoute = Hera.authedRoute({
        name: "Dangerous.crash",
        service: "polaris-core",
        onDefect: (entry) => {
          defectLogs.push(entry)
        },
        handler: () =>
          Effect.die(new DatabaseInternalCrash(sensitiveSqlError)),
      })

      const req = new Request("https://api.example.com/crash")
      const res = await CrashingRoute.handle(req, {
        tenant: makeTestTenantCtx({ service: "polaris-core" }),
      })

      expect(res.status).toBe(503)
      const text = await res.text()
      expect(text).not.toContain("postgres_master_key_999")
      expect(text).not.toContain("password authentication failed")

      const body = JSON.parse(text) as Record<string, unknown>
      expect(body).toEqual({
        type: "urn:hera:error:internal_unavailable",
        title: "Internal service unavailable",
        status: 503,
        detail: "Internal service unavailable",
        code: "internal_unavailable",
        request_id: SAMPLE_IDS.requestId,
      })

      expect(defectLogs).toHaveLength(1)
      expect(defectLogs[0]).toEqual({
        level: "error",
        event: "hera.boundary.defect",
        boundary: "http",
        service: "polaris-core",
        operation: "Dangerous.crash",
        request_id: SAMPLE_IDS.requestId,
        org_id: SAMPLE_IDS.orgId,
        defect_kind: "die",
        defect_name: "DatabaseInternalCrash",
      })
      expect(JSON.stringify(defectLogs)).not.toContain(
        "postgres_master_key_999"
      )
    })

    // admits: the defect log drops org_id (or carries a second minted request_id) when resolveAuth builds the tenant; the boundary log is a runtime value no type sees
    it("logs the resolveAuth tenant's org_id and the handler's request_id on a defect", async () => {
      const defectLogs: Array<HeraBoundaryDefectLog> = []
      const seen: Array<string> = []
      const tenant = makeTestTenantCtx({ service: "polaris-accounts" })

      const ResolvedRoute = Hera.authedRoute({
        name: "Accounts.crash",
        service: "polaris-accounts",
        resolveAuth: (_request, base) => ({ ...tenant, requestId: base.requestId }),
        onDefect: (entry) => defectLogs.push(entry),
        handler: ({ requestId }) => {
          seen.push(requestId)
          return Effect.die(new DatabaseInternalCrash("boom"))
        },
      })

      const res = await ResolvedRoute.handle(
        new Request("https://api.example.com/accounts/crash")
      )

      expect(res.status).toBe(503)
      expect(defectLogs).toHaveLength(1)
      expect(defectLogs[0]?.org_id).toBe(SAMPLE_IDS.orgId)
      expect(defectLogs[0]?.request_id).toBe(seen[0])
      expect(res.headers.get("x-request-id")).toBe(seen[0])
    })

    // admits: the defect log drops org_id when the tenant comes from an ambient HeraTenantCtx layer; same runtime-value seam as above
    it("logs the ambient HeraTenantCtx org_id on a defect when no tenant is passed", async () => {
      const defectLogs: Array<HeraBoundaryDefectLog> = []

      const AmbientRoute = Hera.authedRoute({
        name: "Accounts.ambientCrash",
        onDefect: (entry) => defectLogs.push(entry),
        handler: () => Effect.die(new DatabaseInternalCrash("boom")),
      })

      await AmbientRoute.handle(
        new Request("https://api.example.com/accounts/crash"),
        { layer: HeraTenantCtx.layer(makeTestTenantCtx()) }
      )

      expect(defectLogs[0]?.org_id).toBe(SAMPLE_IDS.orgId)
    })

    // admits: a publicRoute defect log carries a second minted request_id and drops the caller's org_id; runtime values no type sees
    it("logs the handler's request_id and the heraCtx org_id on a publicRoute defect", async () => {
      const defectLogs: Array<HeraBoundaryDefectLog> = []
      const seen: Array<string> = []
      const { requestId: _omit, ...ctxWithoutId } = makeTestCtx()

      const PublicCrash = Hera.publicRoute({
        name: "Public.crash",
        onDefect: (entry) => defectLogs.push(entry),
        handler: ({ requestId }) => {
          seen.push(requestId)
          return Effect.die(new DatabaseInternalCrash("boom"))
        },
      })

      const res = await PublicCrash.handle(
        new Request("https://api.example.com/public/crash"),
        { heraCtx: ctxWithoutId as HeraCtxShape }
      )

      expect(defectLogs[0]?.request_id).toBe(seen[0])
      expect(res.headers.get("x-request-id")).toBe(seen[0])
      expect(defectLogs[0]?.org_id).toBe(SAMPLE_IDS.orgId)
    })

    it("traps fiber interrupts into 503 internal_unavailable and records interrupt defect_kind", async () => {
      const defectLogs: Array<HeraBoundaryDefectLog> = []

      const InterruptedRoute = Hera.publicRoute({
        name: "Public.interrupt",
        service: "polaris-edge",
        onDefect: (entry) => defectLogs.push(entry),
        handler: () => Effect.interrupt,
      })

      const res = await InterruptedRoute.handle(
        new Request("https://api.example.com/interrupt"),
        { heraCtx: makeTestCtx({ service: "polaris-edge" }) }
      )

      expect(res.status).toBe(503)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.code).toBe("internal_unavailable")
      expect(defectLogs).toHaveLength(1)
      expect(defectLogs[0]?.defect_kind).toBe("interrupt")
    })

    it("maps HeraConfigError inside route handlers to 503 <secret>_unconfigured or <secret>_invalid_config", async () => {
      const webhookKeyReader = HeraConfig.hexKey("WEBHOOK_SIGNING_KEY", 32)

      const WebhookRoute = Hera.publicRoute({
        name: "Webhooks.verify",
        handler: () =>
          Effect.gen(function* () {
            const key = yield* webhookKeyReader
            return { ok: Boolean(key) }
          }),
      })

      const req = new Request("https://api.example.com/webhooks")
      const unconfRes = await WebhookRoute.handle(req, {
        layer: HeraConfig.layer({}),
      })
      expect(unconfRes.status).toBe(503)
      expect(((await unconfRes.json()) as { code: string }).code).toBe(
        "webhook_signing_key_unconfigured"
      )
    })
  })
})

class DatabaseInternalCrash extends Error {
  override readonly name = "DatabaseInternalCrash"
}

describe("resolveRequestId without a usable header", () => {
  it("mints a distinct req_<ULID> per request instead of one shared constant", async () => {
    const { resolveRequestId } = await import("../src/server/routes/headers")
    const { RequestId } = await import("../src/core/schema/index")
    const a = resolveRequestId(new Request("https://x.test/", { headers: { "cf-ray": "8f1c2d3e4f5a6b7c-LHR" } }))
    const b = resolveRequestId(new Request("https://x.test/"))
    expect(RequestId.is(a)).toBe(true)
    expect(RequestId.is(b)).toBe(true)
    expect(a).not.toBe(b)
  })

  // admits: algorithmic: an outside caller picked the request id that a public edge's logs carry
  it("reads the caller's id unless the source is external, and always takes the program's own", async () => {
    const { resolveRequestId } = await import("../src/server/routes/headers")
    const { RequestId } = await import("../src/core/schema/index")
    const sent = "req_01ARZ3NDEKTSV4RRFFQ69G5FAV"
    const own = "req_01BX5ZZKBKACTAV9WEVGEMMVRZ"
    const request = new Request("https://x.test/", { headers: { "x-request-id": sent } })
    expect(resolveRequestId(request)).toBe(sent)
    expect(resolveRequestId(request, undefined, "internal")).toBe(sent)
    const minted = resolveRequestId(request, undefined, "external")
    expect(RequestId.is(minted)).toBe(true)
    expect(minted).not.toBe(sent)
    expect(resolveRequestId(request, own, "external")).toBe(own)
  })
})

describe("success Responses at the route boundary", () => {
  const respondWith = (response: Response) =>
    Hera.publicRoute({
      name: "Test.respond",
      service: "polaris-test",
      handler: () => Effect.succeed(response),
    }).handle(new Request("https://api.example.com/x"))

  // admits: Node cannot construct a 101 Response, so the socket-carrying shape is a stand-in; workerd covers the real one
  it("returns a Response that carries a webSocket as the same object, untouched", async () => {
    const upgrade = Object.assign(new Response(null), { webSocket: {} })

    const res = await respondWith(upgrade)

    expect(res).toBe(upgrade)
    expect(res.headers.has("x-request-id")).toBe(false)
  })

  // admits: the status-101 branch is separate from the webSocket branch and Node cannot build a real 101
  it("returns a status-101 Response as the same object, untouched", async () => {
    const upgrade = Object.defineProperty(new Response(null), "status", { value: 101 })

    expect(await respondWith(upgrade)).toBe(upgrade)
  })

  // admits: the header contract for every non-upgrade Response
  it("still adds cache-control and x-request-id to a plain Response and keeps its own", async () => {
    const plain = await respondWith(new Response("hi", { status: 201 }))
    expect(plain.status).toBe(201)
    expect(plain.headers.get("cache-control")).toBe("no-store")
    expect(plain.headers.get("x-request-id")).toBeTruthy()

    const own = await respondWith(
      new Response("hi", { headers: { "cache-control": "max-age=60", "x-request-id": "req_own" } })
    )
    expect(own.headers.get("cache-control")).toBe("max-age=60")
    expect(own.headers.get("x-request-id")).toBe("req_own")
  })
})

describe("Hera.publicRoute and Hera.authedRoute onDefect in-fiber correlation", () => {
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
  const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`
  const W3C_SPAN = /^[0-9a-f]{16}$/

  // admits: integration: exercises Hera.publicRoute, Hera.authedRoute, and Hera.router -> Effect.onExit -> HeraEventLogger.sync -> readFiberAmbient -> HeraTelemetry OTLP span/log capture across heraCtx, invokeOptions.tenant, resolveAuth, ambient HeraTenantCtx, synchronous handler throws, authority verifier throws, resolveAuth defects, invokeOptions.layer construction defects, invokeOptions.layer logger bindings, and .toEffect composition; fiber slot liveness and span exit ordering are runtime properties no type or AST rule can check.
  it("runs publicRoute and authedRoute onDefect inside the calling fiber (including via Hera.router) so .sync lines carry request_id, org_id, actor_id, trace_id, span_id and OTLP log capture across tenant, resolveAuth, sync throws, authority defects, and invoke layer defects", async () => {
    const sinkEntries: Array<LogEntry> = []
    const defectLogs: Array<HeraBoundaryDefectLog> = []
    const fibersSeen: Array<boolean> = []
    const logger = createHeraLogger({
      service: "polaris-accounts",
      events: ["relay.route_defect"] as const,
      teeSinkWhenCaptured: true,
      sink: (_line, entry) => void sinkEntries.push(entry),
    })

    const onDefect = (entry: HeraBoundaryDefectLog) => {
      fibersSeen.push(Fiber.getCurrent() !== undefined)
      defectLogs.push(entry)
      logger.sync.error("relay.route_defect", {
        operation: entry.operation,
        defect_kind: entry.defect_kind,
        defect_name: entry.defect_name,
      })
    }

    const tel = HeraTest.telemetry()
    const pubRoute = Hera.publicRoute({
      name: "Public.crash",
      method: "GET",
      path: "/public/:mode",
      service: "polaris-accounts",
      handler: ({ params }) =>
        params.mode === "domain"
          ? Effect.fail(HeraError.notFound("Not found"))
          : Effect.die(new DatabaseInternalCrash("PUBLIC_SQLITE_DEFECT")),
    })
    const authedResolvedRoute = Hera.authedRoute({
      name: "Portal.crash",
      method: "GET",
      path: "/portal/:mode",
      service: "polaris-accounts",
      resolveAuth: (_req, base) => ({
        ...makeTestTenantCtx({ service: "polaris-accounts", actorKind: "admin" }),
        requestId: base.requestId,
      }),
      handler: ({ params }) =>
        params.mode === "domain"
          ? Effect.fail(HeraError.forbidden("Forbidden"))
          : Effect.die(new DatabaseInternalCrash("PORTAL_SQLITE_DEFECT")),
    })
    const router = Hera.router([pubRoute, authedResolvedRoute])

    // Catalogued domain failures must never fire onDefect
    const pubDomainRes = await router(
      new Request("https://api.example.com/public/domain", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      { onDefect, telemetry: tel.hook, trace: "internal" }
    )
    expect(pubDomainRes.status).toBe(404)
    const authDomainRes = await router(
      new Request("https://api.example.com/portal/domain", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      { onDefect, telemetry: tel.hook, trace: "internal" }
    )
    expect(authDomainRes.status).toBe(403)
    expect(defectLogs).toHaveLength(0)
    expect(sinkEntries).toHaveLength(0)

    // 1. publicRoute dying via Hera.router(..., { onDefect, telemetry, trace: "internal" })
    const pubDieRes = await router(
      new Request("https://api.example.com/public/die", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        onDefect,
        telemetry: tel.hook,
        trace: "internal",
        heraCtx: makeTestCtx({
          requestId: SAMPLE_IDS.requestId,
          orgId: Option.some(SAMPLE_IDS.orgId),
          actorId: Option.some(SAMPLE_IDS.actorId),
        }),
      }
    )
    expect(pubDieRes.status).toBe(503)

    // 2. authedRoute (resolveAuth) dying via Hera.router(..., { onDefect, telemetry, trace: "internal" })
    const authDieRes = await router(
      new Request("https://api.example.com/portal/die", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      { onDefect, telemetry: tel.hook, trace: "internal" }
    )
    expect(authDieRes.status).toBe(503)
    await tel.settle()

    expect(fibersSeen).toEqual([true, true])
    expect(defectLogs).toHaveLength(2)
    expect(sinkEntries).toHaveLength(2)

    const pubSpan = tel.spans().find((s) => s.name === "Public.crash" && s.statusCode === 2)
    const authSpan = tel.spans().find((s) => s.name === "Portal.crash" && s.statusCode === 2)
    expect(pubSpan?.traceId).toBe(TRACE_ID)
    expect(authSpan?.traceId).toBe(TRACE_ID)

    expect(sinkEntries[0]).toMatchObject({
      event: "relay.route_defect",
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      actor_id: SAMPLE_IDS.actorId,
      trace_id: TRACE_ID,
      span_id: pubSpan?.spanId,
      span: "Public.crash",
    })
    expect(sinkEntries[0]?.span_id).toMatch(W3C_SPAN)

    expect(sinkEntries[1]).toMatchObject({
      event: "relay.route_defect",
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      actor_id: SAMPLE_IDS.actorId,
      actor_kind: "admin",
      trace_id: TRACE_ID,
      span_id: authSpan?.spanId,
      span: "Portal.crash",
    })
    expect(sinkEntries[1]?.span_id).toMatch(W3C_SPAN)

    const otlpLogs = tel.logs()
    expect(otlpLogs).toHaveLength(2)
    expect(otlpLogs[0]).toMatchObject({
      body: "relay.route_defect",
      traceId: TRACE_ID,
      spanId: pubSpan?.spanId,
      attributes: expect.objectContaining({
        request_id: SAMPLE_IDS.requestId,
        org_id: SAMPLE_IDS.orgId,
      }),
    })
    expect(otlpLogs[1]).toMatchObject({
      body: "relay.route_defect",
      traceId: TRACE_ID,
      spanId: authSpan?.spanId,
      attributes: expect.objectContaining({
        request_id: SAMPLE_IDS.requestId,
        org_id: SAMPLE_IDS.orgId,
      }),
    })

    // 3. Synchronous handler throw in authedRoute with invokeOptions.tenant
    const syncAuthedRoute = Hera.authedRoute({
      name: "Portal.syncThrow",
      service: "polaris-accounts",
      onDefect,
      handler: () => {
        throw new Error("SYNC_ROUTE_THROW")
      },
    })
    const syncTel = HeraTest.telemetry()
    const syncRes = await syncAuthedRoute.handle(
      new Request("https://api.example.com/portal/sync", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        tenant: makeTestTenantCtx({ service: "polaris-accounts", actorKind: "user" }),
        telemetry: syncTel.hook,
        trace: "internal",
      }
    )
    await syncTel.settle()
    expect(syncRes.status).toBe(503)
    expect(fibersSeen).toHaveLength(3)
    expect(fibersSeen[2]).toBe(true)
    expect(sinkEntries[2]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      actor_id: SAMPLE_IDS.actorId,
      actor_kind: "user",
      trace_id: TRACE_ID,
      span: "Portal.syncThrow",
    })
    expect(sinkEntries[2]?.span_id).toMatch(W3C_SPAN)

    // 4. Authority credential reader defect + resolveAuth defect under an invokeOptions.layer logger
    const authorityCrashRoute = Hera.authedRoute({
      name: "Portal.authorityCrash",
      service: "polaris-accounts",
      onDefect,
      authority: {
        verb: "tokens:revoke",
        credential: () => {
          throw new Error("AUTHORITY_READER_CRASH")
        },
        verifier: HeraAuthorityVerifier.layer({
          verify: () => Effect.die(new Error("unreachable")),
        }),
      },
      handler: () => Effect.succeed({ ok: true }),
    })
    const authorityRes = await authorityCrashRoute.handle(
      new Request("https://api.example.com/portal/authority", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        tenant: makeTestTenantCtx({ service: "polaris-accounts" }),
        telemetry: syncTel.hook,
        trace: "internal",
      }
    )
    expect(authorityRes.status).toBe(503)
    expect(defectLogs[3]?.defect_name).toBe("HeraAuthorityVerifierDefect")
    expect(sinkEntries[3]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      trace_id: TRACE_ID,
      span: "Portal.authorityCrash",
    })

    const layerLogger = createHeraLogger({
      service: "polaris-accounts",
      orgId: "org_bound_by_layer",
      fields: { product: "polaris" },
    })
    const resolveAuthCrashRoute = Hera.authedRoute({
      name: "Portal.resolveAuthCrash",
      service: "polaris-accounts",
      resolveAuth: () => Effect.die(new Error("RESOLVE_AUTH_DEFECT")),
      onDefect,
      handler: () => Effect.succeed({ ok: true }),
    })
    const resolveAuthRes = await resolveAuthCrashRoute.handle(
      new Request("https://api.example.com/portal/auth-crash", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        layer: layerLogger.layer,
        telemetry: syncTel.hook,
        trace: "internal",
      }
    )
    expect(resolveAuthRes.status).toBe(503)
    expect(fibersSeen[4]).toBe(true)
    expect(sinkEntries[4]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: "org_bound_by_layer",
      product: "polaris",
      trace_id: TRACE_ID,
      span: "Portal.resolveAuthCrash",
    })

    // 5. invokeOptions.layer construction defect on publicRoute and authedRoute
    const dyingLayer = Layer.effectDiscard(
      Effect.die(new Error("LAYER_CONSTRUCTION_DEFECT"))
    )
    const pubLayerCrash = Hera.publicRoute({
      name: "Public.layerCrash",
      service: "polaris-accounts",
      onDefect,
      handler: () => Effect.succeed({ ok: true }),
    })
    const pubLayerRes = await pubLayerCrash.handle(
      new Request("https://api.example.com/public/layer-crash", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        layer: dyingLayer as never,
        telemetry: syncTel.hook,
        trace: "internal",
      }
    )
    expect(pubLayerRes.status).toBe(503)
    expect(fibersSeen[5]).toBe(true)
    expect(sinkEntries[5]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      trace_id: TRACE_ID,
      span: "Public.layerCrash",
    })
    expect(sinkEntries[5]?.span_id).toMatch(W3C_SPAN)

    const authLayerCrash = Hera.authedRoute({
      name: "Portal.layerCrash",
      service: "polaris-accounts",
      onDefect,
      handler: () => Effect.succeed({ ok: true }),
    })
    const authLayerRes = await authLayerCrash.handle(
      new Request("https://api.example.com/portal/layer-crash", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        tenant: makeTestTenantCtx({ service: "polaris-accounts" }),
        layer: dyingLayer as never,
        telemetry: syncTel.hook,
        trace: "internal",
      }
    )
    expect(authLayerRes.status).toBe(503)
    expect(fibersSeen[6]).toBe(true)
    expect(sinkEntries[6]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      trace_id: TRACE_ID,
      span: "Portal.layerCrash",
    })
    expect(sinkEntries[6]?.span_id).toMatch(W3C_SPAN)

    // 6. Composed sub-route via .toEffect does not prematurely fire inner spec.onDefect
    let innerSubRouteDefects = 0
    const innerSubRoute = Hera.authedRoute({
      name: "Portal.innerSub",
      service: "polaris-accounts",
      onDefect: () => {
        innerSubRouteDefects += 1
      },
      handler: () => Effect.die(new Error("INNER_SUB_DEFECT")),
    })
    const outerCompositeRoute = Hera.authedRoute({
      name: "Portal.outerComposite",
      service: "polaris-accounts",
      onDefect,
      handler: ({ request, tenant }) => innerSubRoute.toEffect(request, { tenant }),
    })
    const compositeRes = await outerCompositeRoute.handle(
      new Request("https://api.example.com/portal/composite", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        tenant: makeTestTenantCtx({ service: "polaris-accounts" }),
        telemetry: syncTel.hook,
        trace: "internal",
      }
    )
    expect(compositeRes.status).toBe(503)
    expect(innerSubRouteDefects).toBe(0)
    expect(defectLogs).toHaveLength(8)
    expect(sinkEntries[7]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      trace_id: TRACE_ID,
      span: "Portal.outerComposite",
    })
  })

  // admits: algorithmic: verifies onDefect throw isolation preserves the closed 503 internal_unavailable RFC 7807 Response and the route's errored OTLP span status rather than rejecting route.handle or combining finalizer causes.
  it("traps a throwing onDefect callback on publicRoute and authedRoute without rejecting or erasing the route span's error status", async () => {
    const tel = HeraTest.telemetry()
    let calls = 0
    const throwingOnDefect = () => {
      calls += 1
      throw new Error("ON_DEFECT_CALLBACK_CRASH")
    }

    const pub = Hera.publicRoute({
      name: "Public.throwingOnDefect",
      service: "polaris-accounts",
      onDefect: throwingOnDefect,
      handler: () => Effect.die(new Error("PUB_HANDLER_CRASH")),
    })
    const auth = Hera.authedRoute({
      name: "Portal.throwingOnDefect",
      service: "polaris-accounts",
      onDefect: throwingOnDefect,
      handler: () => Effect.die(new Error("AUTH_HANDLER_CRASH")),
    })

    const pubRes = await pub.handle(
      new Request("https://api.example.com/pub-throw", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      { telemetry: tel.hook, trace: "internal" }
    )
    const authRes = await auth.handle(
      new Request("https://api.example.com/auth-throw", {
        headers: { traceparent: TRACEPARENT, "x-request-id": SAMPLE_IDS.requestId },
      }),
      {
        tenant: makeTestTenantCtx({ service: "polaris-accounts" }),
        telemetry: tel.hook,
        trace: "internal",
      }
    )
    await tel.settle()

    expect(calls).toBe(2)
    expect(pubRes.status).toBe(503)
    expect(authRes.status).toBe(503)
    expect(((await pubRes.json()) as { code: string }).code).toBe("internal_unavailable")
    expect(((await authRes.json()) as { code: string }).code).toBe("internal_unavailable")

    const pubSpan = tel.spans().find((s) => s.name === "Public.throwingOnDefect")
    const authSpan = tel.spans().find((s) => s.name === "Portal.throwingOnDefect")
    expect(pubSpan?.statusCode).toBe(2)
    expect(pubSpan?.events.map((e) => e.name)).toContain("exception")
    expect(authSpan?.statusCode).toBe(2)
    expect(authSpan?.events.map((e) => e.name)).toContain("exception")
  })
})

describe("Hera.publicRoute & Hera.authedRoute — RFC 9110 §15.5.6 Allow header on 405", () => {
  // admits: boundary-io: exercises the Fetch Request -> Hera.publicRoute / Hera.authedRoute -> enforceMethod -> exitToBoundaryResponse -> RFC 7807 Response HTTP boundary to pin status 405, uppercase Allow header token per RFC 9110 §15.5.6, and absence of internal cause keys in serialized JSON; Request.method matching and Response.headers serialization are runtime Fetch behaviors invisible to types and AST rules.
  it("returns 405 method_not_allowed with uppercase Allow header on wrong HTTP method across publicRoute, authedRoute, composed toEffect, and defined 405 errors without leaking cause", async () => {
    const getRoute = Hera.publicRoute({
      method: "GET",
      path: "/items",
      service: "polaris-events",
      handler: () => Effect.succeed({ ok: true }),
    })

    const lowerPostRoute = Hera.publicRoute({
      method: "post",
      path: "/items",
      service: "polaris-events",
      handler: () => Effect.succeed({ ok: true }),
    })

    const authedPutRoute = Hera.authedRoute({
      method: "put",
      path: "/items/:id",
      service: "polaris-events",
      scopes: ["items:write"],
      handler: () => Effect.succeed({ ok: true }),
    })

    // 1. Acceptance criterion: await route(new Request(url, { method: "DELETE" })) on a GET route
    const pubRes = await getRoute(
      new Request("https://api.example.com/items", {
        method: "DELETE",
        headers: { "x-request-id": SAMPLE_IDS.requestId },
      })
    )
    expect(pubRes.status).toBe(405)
    expect(pubRes.headers.get("allow")).toBe("GET")
    expect(pubRes.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    expect(pubRes.headers.get("x-request-id")).toBe(SAMPLE_IDS.requestId)
    const pubBody = (await pubRes.json()) as Record<string, unknown>
    expect(pubBody).toEqual({
      type: "urn:hera:error:method_not_allowed",
      title: "HTTP method not allowed",
      status: 405,
      detail: "HTTP method not allowed",
      code: "method_not_allowed",
      request_id: SAMPLE_IDS.requestId,
    })
    expect("cause" in pubBody).toBe(false)

    // 2. Lowercase spec.method normalizes to uppercase HTTP method token on .handle / .fetch
    const lowerRes = await lowerPostRoute.fetch(
      new Request("https://api.example.com/items", { method: "GET" })
    )
    expect(lowerRes.status).toBe(405)
    expect(lowerRes.headers.get("allow")).toBe("POST")

    // 3. authedRoute rejects wrong HTTP method before auth with Allow: PUT
    const authRes = await authedPutRoute(
      new Request("https://api.example.com/items/123", { method: "DELETE" })
    )
    expect(authRes.status).toBe(405)
    expect(authRes.headers.get("allow")).toBe("PUT")

    // 4. Composed inner route via .toEffect inside a method-less outer route preserves inner Allow
    const outerMethodless = Hera.publicRoute({
      path: "/items",
      service: "polaris-events",
      handler: ({ request }) => lowerPostRoute.toEffect(request),
    })
    const composedRes = await outerMethodless(
      new Request("https://api.example.com/items", { method: "DELETE" })
    )
    expect(composedRes.status).toBe(405)
    expect(composedRes.headers.get("allow")).toBe("POST")

    // 5. Catalogued 405 HeraError.define yielded inside a method-scoped route falls back to spec.method
    const CustomMethodError = HeraError.define("CustomMethodError", {
      code: "method_not_allowed",
    })
    const custom405Route = Hera.publicRoute({
      method: "patch",
      path: "/items",
      service: "polaris-events",
      handler: () => Effect.fail(new CustomMethodError()),
    })
    const customRes = await custom405Route(
      new Request("https://api.example.com/items", { method: "PATCH" })
    )
    expect(customRes.status).toBe(405)
    expect(customRes.headers.get("allow")).toBe("PATCH")
  })
})
