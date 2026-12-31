import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
  createHeraLogger,
  Hera,
  HeraAuthedCtx,
  type HeraBoundaryDefectLog,
  HeraError,
  HeraLoggerService,
  type HeraRpcClient,
  type HeraRpcFailOf,
  type HeraRpcMethod,
  HeraTenantCtx,
  isHeraRpcResult,
  type LogEntry,
  OrgId,
  YakId,
} from "../src/index"
import {
  HeraTest,
  SAMPLE_IDS,
  withTestCtx,
  withTestTenantCtx,
} from "../src/testing/index"

describe("Hera.rpcMethod & Hera.rpcClient — Structured-Clone-safe RPC boundary", () => {
  const ClusterLookupError = HeraError.define("ClusterLookupError", {
    code: "not_found",
    publicMessage: "Cluster was not found for organization",
    fields: {
      orgId: OrgId,
      yakId: YakId,
    },
  })

  const resolveClusterRpc = Hera.rpcMethod({
    name: "Relay.resolveCluster",
    service: "relay",
    input: Schema.Struct({
      orgId: OrgId,
      yakId: YakId,
      mode: Schema.Literals(["ok", "domain_error", "defect"]),
    }),
    handler: (input) =>
      Effect.gen(function* () {
        const tenant = yield* HeraTenantCtx
        if (input.mode === "domain_error") {
          return yield* new ClusterLookupError({
            orgId: input.orgId,
            yakId: input.yakId,
          })
        }
        if (input.mode === "defect") {
          return yield* Effect.die(
            new Error("INTERNAL_D1_SQLITE_CORRUPTION_SECRET_PATH")
          )
        }
        return {
          clusterName: `cluster-${input.yakId}`,
          orgId: tenant.orgId,
          service: tenant.service,
        }
      }),
  })

  it("marshals Effect success and failure into Structured-Clone-safe POJOs across structuredClone()", async () => {
    const okWire = await resolveClusterRpc(
      {
        orgId: SAMPLE_IDS.orgId,
        yakId: SAMPLE_IDS.yakId,
        mode: "ok",
      },
      {
        requestId: SAMPLE_IDS.requestId,
        orgId: SAMPLE_IDS.orgId,
        actorId: SAMPLE_IDS.actorId,
      }
    )

    // Must survive structuredClone (workerd JsRpc boundary check)
    const clonedOk = structuredClone(okWire)
    expect(clonedOk).toEqual({
      ok: true,
      value: {
        clusterName: `cluster-${SAMPLE_IDS.yakId}`,
        orgId: SAMPLE_IDS.orgId,
        service: "relay",
      },
    })
    expect(Object.getPrototypeOf(clonedOk)).toBe(Object.prototype)

    const errWire = await resolveClusterRpc(
      {
        orgId: SAMPLE_IDS.orgId,
        yakId: SAMPLE_IDS.yakId,
        mode: "domain_error",
      },
      {
        requestId: SAMPLE_IDS.requestId,
        orgId: SAMPLE_IDS.orgId,
      }
    )

    const clonedErr = structuredClone(errWire)
    expect(clonedErr).toEqual({
      ok: false,
      status: 404,
      code: "not_found",
      error: "not_found",
      message: "Cluster was not found for organization",
      requestId: SAMPLE_IDS.requestId,
      fields: {
        orgId: SAMPLE_IDS.orgId,
        yakId: SAMPLE_IDS.yakId,
      },
    })
    expect(Object.getPrototypeOf(clonedErr)).toBe(Object.prototype)
  })

  it("rejects invalid RPC input with 400 invalid_rpc_input POJO without echoing sensitive input", async () => {
    const secretBadId = "secret_malformed_org_id_rpc_999"
    const wire = await resolveClusterRpc({
      orgId: secretBadId as unknown as typeof SAMPLE_IDS.orgId,
      yakId: SAMPLE_IDS.yakId,
      mode: "ok",
    })

    const cloned = structuredClone(wire)
    expect(cloned.ok).toBe(false)
    if (!cloned.ok) {
      expect(cloned.status).toBe(400)
      expect(cloned.code).toBe("invalid_rpc_input")
      expect(JSON.stringify(cloned)).not.toContain(secretBadId)
    }
  })

  it("traps defects inside rpcMethod into 503 <service>_unavailable POJO without throwing across JsRpc", async () => {
    const defectLogs: Array<HeraBoundaryDefectLog> = []
    const crashingMethod = Hera.rpcMethod({
      name: "Relay.crash",
      service: "relay",
      onDefect: (log) => defectLogs.push(log),
      handler: () =>
        Effect.die(new Error("SENSITIVE_STACK_TRACE_TOKEN_abc123")),
    })

    const wire = await crashingMethod(undefined, {
      requestId: SAMPLE_IDS.requestId,
      orgId: SAMPLE_IDS.orgId,
    })

    const cloned = structuredClone(wire)
    expect(cloned).toEqual({
      ok: false,
      status: 503,
      code: "relay_unavailable",
      error: "relay_unavailable",
      message: "Upstream service unavailable",
      requestId: SAMPLE_IDS.requestId,
    })
    expect(JSON.stringify(cloned)).not.toContain(
      "SENSITIVE_STACK_TRACE_TOKEN_abc123"
    )
    expect(defectLogs).toHaveLength(1)
    expect(defectLogs[0]?.boundary).toBe("rpc")
    expect(defectLogs[0]?.defect_kind).toBe("die")
  })

  it("unmarshals Hera.rpcMethod responses in Hera.rpcClient and propagates HeraTenantCtx metadata automatically", async () => {
    const fakeServiceBinding = {
      resolveCluster: resolveClusterRpc,
    }

    const client = Hera.rpcClient(fakeServiceBinding, {
      service: "relay",
    })

    // 1. Success path with automatic HeraTenantCtx forwarding
    const okResult = await Effect.runPromise(
      withTestTenantCtx(
        client.resolveCluster({
          orgId: SAMPLE_IDS.orgId,
          yakId: SAMPLE_IDS.yakId,
          mode: "ok",
        })
      )
    )
    expect(okResult).toEqual({
      clusterName: `cluster-${SAMPLE_IDS.yakId}`,
      orgId: SAMPLE_IDS.orgId,
      service: "relay",
    })

    // 2. Typed domain error path rehydrates into HeraError with status 404 & fields
    const domainErr = await Effect.runPromise(
      Effect.flip(
        withTestTenantCtx(
          client.resolveCluster({
            orgId: SAMPLE_IDS.orgId,
            yakId: SAMPLE_IDS.yakId,
            mode: "domain_error",
          })
        )
      )
    )
    expect(HeraError.is(domainErr)).toBe(true)
    expect(domainErr.status).toBe(404)
    expect(domainErr.code).toBe("not_found")
    expect(domainErr.fields).toEqual({
      orgId: SAMPLE_IDS.orgId,
      yakId: SAMPLE_IDS.yakId,
    })
  })

  it("maps workerd JsRpc transport rejections ('Network connection lost.') to 503 <service>_unavailable with retryable=true", async () => {
    const transportEvents: Array<{
      readonly service: string
      readonly method: string
      readonly retryable: boolean
      readonly errorName: string
      readonly attempt: number
      readonly timedOut: boolean
    }> = []

    const brokenBinding = {
      async ingestEvent(_payload: { readonly id: string }) {
        throw new Error(
          "Network connection lost. internal_stub_address=10.0.0.42"
        )
      },
    }

    const client = Hera.rpcClient(brokenBinding, {
      service: "console",
      onTransportError: (info) => transportEvents.push(info),
    })

    const err = await Effect.runPromise(
      Effect.flip(
        withTestCtx(client.ingestEvent({ id: "evt_1" }), {
          service: "gateway",
        })
      )
    )

    expect(HeraError.is(err)).toBe(true)
    expect(err.status).toBe(503)
    expect(err.code).toBe("console_unavailable")
    expect(err.fields).toEqual({
      service: "console",
      method: "ingestEvent",
      retryable: true,
    })
    expect(JSON.stringify(err.toProblemDetails())).not.toContain("10.0.0.42")
    expect(transportEvents).toEqual([
      {
        service: "console",
        method: "ingestEvent",
        retryable: true,
        errorName: "Error",
        attempt: 1,
        timedOut: false,
      },
    ])
  })

  it("rehydrates an RFC 7807 problem details value (no `ok`) into a typed HeraError", async () => {
    const problem = await new ClusterLookupError({
      orgId: SAMPLE_IDS.orgId,
      yakId: SAMPLE_IDS.yakId,
    })
      .toResponse({ requestId: SAMPLE_IDS.requestId })
      .json()
    const binding = {
      async resolveCluster() {
        return problem
      },
    }
    const client = Hera.rpcClient(binding, { service: "relay" })

    const err = await Effect.runPromise(
      Effect.flip(withTestCtx(client.resolveCluster()))
    )

    expect(problem).not.toHaveProperty("ok")
    expect(HeraError.is(err)).toBe(true)
    expect(err.status).toBe(404)
    expect(err.code).toBe("not_found")
    expect(err.requestId).toBe(SAMPLE_IDS.requestId)
    expect(err.fields).toEqual({
      orgId: SAMPLE_IDS.orgId,
      yakId: SAMPLE_IDS.yakId,
    })
  })

  // admits: algorithmic: Response.prototype exposes boolean ok and numeric status getters matching the structural failure-envelope shape at runtime, and an own value property on a 2xx Response matches the success-envelope shape; no static type check guards unknown wire values.
  it("isHeraRpcResult refuses 2xx and non-2xx Response instances while accepting POJO envelopes", () => {
    const notFound = new Response("x", { status: 404 })
    const okResp = new Response("ok", { status: 200 })
    const okRespWithValue = Object.assign(new Response("ok", { status: 200 }), {
      value: "shadowed",
    })

    expect(isHeraRpcResult(notFound)).toBe(false)
    expect(isHeraRpcResult(okResp)).toBe(false)
    expect(isHeraRpcResult(okRespWithValue)).toBe(false)
    expect(isHeraRpcResult({ ok: true, value: { id: "1" } })).toBe(true)
    expect(
      isHeraRpcResult({
        ok: false,
        status: 404,
        code: "not_found",
        error: "not_found",
        message: "Not found",
      })
    ).toBe(true)
  })

  // admits: integration: exercises invokeRpcBindingMethod across instanceof Response, isHeraRpcResult, isFailureWire, and transport catch for both direct calls and .call(method, ...).
  it("passes raw non-2xx and 2xx Response return values through Hera.rpcClient unchanged while preserving envelope and transport failures", async () => {
    const binding = {
      async portal(path: string): Promise<Response> {
        if (path === "/crash") {
          throw new Error("Network connection lost.")
        }
        if (path === "/missing") {
          return new Response("x", {
            status: 404,
            headers: { "x-portal": "miss", "content-type": "text/plain" },
          })
        }
        return new Response("portal-ok", {
          status: 200,
          headers: { "x-portal": "hit" },
        })
      },
      async verify(): Promise<
        | { readonly ok: true; readonly value: { readonly valid: true } }
        | {
            readonly ok: false
            readonly status: 401
            readonly code: "unauthorized"
            readonly error: "unauthorized"
            readonly message: string
          }
      > {
        return {
          ok: false,
          status: 401,
          code: "unauthorized",
          error: "unauthorized",
          message: "Authentication required",
        }
      },
    }

    const client = Hera.rpcClient(() => binding, { service: "accounts" })

    const missDirect: Response = await Effect.runPromise(client.portal("/missing"))
    expect(missDirect).toBeInstanceOf(Response)
    expect(missDirect.status).toBe(404)
    expect(missDirect.headers.get("x-portal")).toBe("miss")
    expect(await missDirect.text()).toBe("x")

    const missViaCall: Response = await Effect.runPromise(
      client.call("portal", "/missing")
    )
    expect(missViaCall).toBeInstanceOf(Response)
    expect(missViaCall.status).toBe(404)
    expect(await missViaCall.text()).toBe("x")

    const hitDirect: Response = await Effect.runPromise(client.portal("/ok"))
    expect(hitDirect).toBeInstanceOf(Response)
    expect(hitDirect.status).toBe(200)
    expect(hitDirect.headers.get("x-portal")).toBe("hit")
    expect(await hitDirect.text()).toBe("portal-ok")

    const refusal = await Effect.runPromise(Effect.flip(client.verify()))
    expect(HeraError.is(refusal)).toBe(true)
    expect(refusal.status).toBe(401)
    expect(refusal.code).toBe("unauthorized")

    const transportErr = await Effect.runPromise(
      Effect.flip(client.portal("/crash"))
    )
    expect(HeraError.is(transportErr)).toBe(true)
    expect(transportErr.status).toBe(503)
    expect(transportErr.code).toBe("accounts_unavailable")
  })

  // admits: algorithmic: Date instances have typeof "object" and zero own enumerable properties, so an Object.entries walk silently flattens valid and Invalid Date values to {} unless Date is cloned explicitly before POJO normalization.
  it("preserves Date success values (valid timestamps, Invalid Date, and Date subclasses stripped to Date.prototype) across rpcMethod, structuredClone, and rpcClient", async () => {
    class TaggedDate extends Date {
      readonly extra = "dropped"
      helper() {
        return this.extra
      }
    }

    const valid = new Date("2026-12-21T01:02:03.456Z")
    const invalid = new Date(Number.NaN)
    const subclassed = new TaggedDate("2026-06-15T12:30:00.000Z")

    const echoDates = Hera.rpcMethod({
      name: "Relay.echoDates",
      service: "relay",
      handler: () =>
        Effect.succeed({
          valid,
          invalid,
          subclassed,
        }),
    })

    const wire = structuredClone(await echoDates())
    expect(wire.ok).toBe(true)
    if (wire.ok) {
      expect(wire.value.valid).toBeInstanceOf(Date)
      expect(wire.value.valid.toISOString()).toBe("2026-12-21T01:02:03.456Z")
      expect(wire.value.invalid).toBeInstanceOf(Date)
      expect(Number.isNaN(wire.value.invalid.getTime())).toBe(true)
      expect(wire.value.subclassed).toBeInstanceOf(Date)
      expect(Object.getPrototypeOf(wire.value.subclassed)).toBe(Date.prototype)
      expect(wire.value.subclassed.toISOString()).toBe("2026-06-15T12:30:00.000Z")
      expect("extra" in wire.value.subclassed).toBe(false)
    }

    const client = Hera.rpcClient({ echoDates }, { service: "relay" })
    const out = await Effect.runPromise(client.echoDates())
    expect(out.valid.getTime()).toBe(valid.getTime())
    expect(Number.isNaN(out.invalid.getTime())).toBe(true)
    expect(out.subclassed.getTime()).toBe(subclassed.getTime())
  })

  // admits: algorithmic: Map stores entries in [[MapData]] with zero own enumerable properties, so an Object.entries walk flattens Map to {}; recursive entry normalization must preserve non-string keys and undefined values while normalizing nested class instances and omitting non-wire members.
  it("preserves Map success values with recursive key/value normalization across rpcMethod, structuredClone, and rpcClient", async () => {
    class RecordEntry extends Schema.Class<RecordEntry>("RecordEntry")({
      id: Schema.String,
    }) {}

    const objKey = { scope: "primary" }
    const echoMap = Hera.rpcMethod({
      name: "Relay.echoMap",
      service: "relay",
      handler: () => {
        const m = new Map<unknown, unknown>([
          ["count", 42],
          [99n, new RecordEntry({ id: "rec_1" })],
          [objKey, new Date("2026-12-21T00:00:00.000Z")],
          ["optional", undefined],
          ["fn", () => "SECRET_CLOSURE_SOURCE"],
          [Symbol("sym"), "ignored"],
          ["err", new Error("SECRET_INTERNAL_ERROR")],
        ])
        return Effect.succeed({ map: m })
      },
    })

    const wire = structuredClone(await echoMap())
    expect(wire.ok).toBe(true)
    if (wire.ok) {
      const received = wire.value.map
      expect(received).toBeInstanceOf(Map)
      expect(Object.getPrototypeOf(received)).toBe(Map.prototype)
      expect(received.size).toBe(4)
      expect(received.get("count")).toBe(42)
      const classEntry = received.get(99n) as { readonly id: string }
      expect(classEntry).toEqual({ id: "rec_1" })
      expect(Object.getPrototypeOf(classEntry)).toBe(Object.prototype)
      expect(received.has("optional")).toBe(true)
      expect(received.get("optional")).toBeUndefined()
      expect(received.has("fn")).toBe(false)
      expect(received.has("err")).toBe(false)
      const foundObjEntry = [...received.entries()].find(
        ([k]) => typeof k === "object" && k !== null && "scope" in k
      )
      expect(foundObjEntry?.[0]).toEqual({ scope: "primary" })
      expect(foundObjEntry?.[1]).toBeInstanceOf(Date)
    }

    const client = Hera.rpcClient({ echoMap }, { service: "relay" })
    const out = await Effect.runPromise(client.echoMap())
    expect(out.map).toBeInstanceOf(Map)
    expect(out.map.get("count")).toBe(42)
    expect(out.map.get(99n)).toEqual({ id: "rec_1" })
  })

  // admits: algorithmic: Set stores elements in [[SetData]] with zero own enumerable properties, so an Object.entries walk flattens Set to {}; recursive element normalization must preserve insertion order and undefined elements while normalizing nested class instances and omitting non-wire members.
  it("preserves Set success values with recursive element normalization across rpcMethod, structuredClone, and rpcClient", async () => {
    class TagItem extends Schema.Class<TagItem>("TagItem")({
      label: Schema.String,
    }) {}

    const echoSet = Hera.rpcMethod({
      name: "Relay.echoSet",
      service: "relay",
      handler: () =>
        Effect.succeed({
          tags: new Set<unknown>([
            "alpha",
            100n,
            undefined,
            new TagItem({ label: "structured" }),
            () => "SECRET_FN",
            Symbol("dropped"),
            new Error("SECRET_ERR"),
          ]),
        }),
    })

    const wire = structuredClone(await echoSet())
    expect(wire.ok).toBe(true)
    if (wire.ok) {
      const tags = wire.value.tags
      expect(tags).toBeInstanceOf(Set)
      expect(Object.getPrototypeOf(tags)).toBe(Set.prototype)
      expect(tags.size).toBe(4)
      expect(tags.has("alpha")).toBe(true)
      expect(tags.has(100n)).toBe(true)
      expect(tags.has(undefined)).toBe(true)
      const items = [...tags]
      expect(items[3]).toEqual({ label: "structured" })
      expect(Object.getPrototypeOf(items[3])).toBe(Object.prototype)
    }

    const client = Hera.rpcClient({ echoSet }, { service: "relay" })
    const out = await Effect.runPromise(client.echoSet())
    expect(out.tags).toBeInstanceOf(Set)
    expect([...out.tags]).toEqual(["alpha", 100n, undefined, { label: "structured" }])
  })

  // admits: algorithmic: RegExp exposes pattern and flags via prototype getters with zero own enumerable keys, so an Object.entries walk flattens RegExp to {}; cloning via source and flags must preserve pattern and flags while resetting stateful lastIndex to 0 per structured clone.
  it("preserves RegExp success values (source, flags, and reset lastIndex) across rpcMethod, structuredClone, and rpcClient", async () => {
    const echoRegExp = Hera.rpcMethod({
      name: "Relay.echoRegExp",
      service: "relay",
      handler: () => {
        const stateful = /cluster-[0-9]+/gimu
        stateful.lastIndex = 9
        return Effect.succeed({ pattern: stateful })
      },
    })

    const wire = await echoRegExp()
    expect(wire.ok).toBe(true)
    if (wire.ok) {
      expect(wire.value.pattern).toBeInstanceOf(RegExp)
      expect(wire.value.pattern.lastIndex).toBe(0)
    }

    const cloned = structuredClone(wire)
    expect(cloned.ok).toBe(true)
    if (cloned.ok) {
      expect(cloned.value.pattern).toBeInstanceOf(RegExp)
      expect(cloned.value.pattern.source).toBe("cluster-[0-9]+")
      expect(cloned.value.pattern.flags).toBe("gimu")
      expect(cloned.value.pattern.lastIndex).toBe(0)
    }

    const client = Hera.rpcClient({ echoRegExp }, { service: "relay" })
    const out = await Effect.runPromise(client.echoRegExp())
    expect(out.pattern).toBeInstanceOf(RegExp)
    expect(out.pattern.test("CLUSTER-42")).toBe(true)
  })

  // admits: algorithmic: bigint primitives have typeof "bigint", which previously bypassed primitive and object branches in toPlainValue and fell into String(value), silently changing runtime typeof from "bigint" to "string".
  it("preserves BigInt primitives, boxed BigInt wrappers, and BigInt64Array views across rpcMethod, structuredClone, and rpcClient", async () => {
    const beyondSafeInt = 9007199254740993n
    const negativeBig = -9007199254740993n
    const echoBigInt = Hera.rpcMethod({
      name: "Relay.echoBigInt",
      service: "relay",
      handler: () =>
        Effect.succeed({
          zero: 0n,
          beyondSafeInt,
          negativeBig,
          boxed: Object(42n) as BigInt,
          typed: new BigInt64Array([negativeBig, 0n, beyondSafeInt]),
        }),
    })

    const wire = structuredClone(await echoBigInt())
    expect(wire.ok).toBe(true)
    if (wire.ok) {
      expect(typeof wire.value.zero).toBe("bigint")
      expect(wire.value.zero).toBe(0n)
      expect(typeof wire.value.beyondSafeInt).toBe("bigint")
      expect(wire.value.beyondSafeInt).toBe(beyondSafeInt)
      expect(wire.value.negativeBig).toBe(negativeBig)
      expect(wire.value.boxed).toBeInstanceOf(BigInt)
      expect(wire.value.boxed.valueOf()).toBe(42n)
      expect(wire.value.typed).toBeInstanceOf(BigInt64Array)
      expect([...wire.value.typed]).toEqual([negativeBig, 0n, beyondSafeInt])
    }

    const client = Hera.rpcClient({ echoBigInt }, { service: "relay" })
    const out = await Effect.runPromise(client.echoBigInt())
    expect(out.beyondSafeInt).toBe(beyondSafeInt)
    expect(out.negativeBig).toBe(negativeBig)
  })

  // admits: integration: exercises Hera.rpcMethod -> exitToRpcResult -> toPlainValue -> structuredClone -> Hera.rpcClient across Effect.void (undefined), boxed Boolean/Number/String wrappers, cyclic object/collection graphs, Redacted secret masking, and function/symbol/Error omission.
  it("preserves undefined (Effect.void), boxed primitives, and cyclic graphs while masking Redacted and stripping non-wire values", async () => {
    const pingVoid = Hera.rpcMethod({
      name: "Relay.pingVoid",
      service: "relay",
      handler: () => Effect.void,
    })

    const echoComplex = Hera.rpcMethod({
      name: "Relay.echoComplex",
      service: "relay",
      handler: () => {
        const cyclicObj: Record<string, unknown> = { label: "node" }
        cyclicObj.self = cyclicObj
        const cyclicMap = new Map<string, unknown>()
        cyclicMap.set("self", cyclicMap)
        const cyclicSet = new Set<unknown>()
        cyclicSet.add(cyclicSet)

        return Effect.succeed({
          boxedBool: new Boolean(false),
          boxedNum: new Number(7.5),
          boxedStr: new String("wrapped"),
          secret: Redacted.make("SUPER_SECRET_CREDENTIAL_VALUE"),
          list: [1, () => "CLOSURE_SECRET_TEXT", Symbol("tag"), new Error("ERR_SECRET_TEXT"), 2],
          cyclicObj,
          cyclicMap,
          cyclicSet,
        })
      },
    })

    const voidWire = structuredClone(await pingVoid())
    expect(voidWire).toEqual({ ok: true, value: undefined })
    expect("value" in voidWire).toBe(true)

    const client = Hera.rpcClient({ pingVoid, echoComplex }, { service: "relay" })
    const voidOut = await Effect.runPromise(client.pingVoid())
    expect(voidOut).toBeUndefined()

    const complexOut = await Effect.runPromise(client.echoComplex())
    expect(complexOut.boxedBool).toBeInstanceOf(Boolean)
    expect(complexOut.boxedBool.valueOf()).toBe(false)
    expect(complexOut.boxedNum).toBeInstanceOf(Number)
    expect(complexOut.boxedNum.valueOf()).toBe(7.5)
    expect(complexOut.boxedStr).toBeInstanceOf(String)
    expect(complexOut.boxedStr.valueOf()).toBe("wrapped")
    expect(complexOut.secret).toBe("[REDACTED]")
    expect(complexOut.list).toEqual([1, undefined, undefined, undefined, 2])
    expect(complexOut.cyclicObj.self).toBe(complexOut.cyclicObj)
    expect(complexOut.cyclicMap.get("self")).toBe(complexOut.cyclicMap)
    expect(complexOut.cyclicSet.has(complexOut.cyclicSet)).toBe(true)
  })
})

const MEMBER_ROLES = ["owner", "admin", "member"] as const
const Actor = Schema.Struct({
  kind: Schema.Literals(["user", "service"]),
  linearUserId: Schema.optional(Schema.String),
  role: Schema.optional(Schema.Literals(MEMBER_ROLES)),
})
const S0 = Schema.Struct({ orgId: OrgId, actor: Actor, f0: Schema.String })
const S1 = Schema.Struct({ orgId: OrgId, actor: Actor, f1: Schema.String })
const S2 = Schema.Struct({ orgId: OrgId, actor: Actor, f2: Schema.String })
const S3 = Schema.Struct({ orgId: OrgId, actor: Actor, f3: Schema.String })
const S4 = Schema.Struct({ orgId: OrgId, actor: Actor, f4: Schema.String })
const S5 = Schema.Struct({ orgId: OrgId, actor: Actor, f5: Schema.String })
const S6 = Schema.Struct({ orgId: OrgId, actor: Actor, f6: Schema.String })
const S7 = Schema.Struct({ orgId: OrgId, actor: Actor, f7: Schema.String })
const S8 = Schema.Struct({ orgId: OrgId, actor: Actor, f8: Schema.String })
const S9 = Schema.Struct({ orgId: OrgId, actor: Actor, f9: Schema.String })
const S10 = Schema.Struct({ orgId: OrgId, actor: Actor, f10: Schema.String })
const S11 = Schema.Struct({ orgId: OrgId, actor: Actor, f11: Schema.String })
const S12 = Schema.Struct({ orgId: OrgId, actor: Actor, f12: Schema.String })
const S13 = Schema.Struct({ orgId: OrgId, actor: Actor, f13: Schema.String })
const S14 = Schema.Struct({ orgId: OrgId, actor: Actor, f14: Schema.String })
const S15 = Schema.Struct({ orgId: OrgId, actor: Actor, f15: Schema.String })
const S16 = Schema.Struct({ orgId: OrgId, actor: Actor, f16: Schema.String })
const S17 = Schema.Struct({ orgId: OrgId, actor: Actor, f17: Schema.String })
const S18 = Schema.Struct({ orgId: OrgId, actor: Actor, f18: Schema.String })
const S19 = Schema.Struct({ orgId: OrgId, actor: Actor, f19: Schema.String })

type LargeServiceRpc = {
  readonly m0: HeraRpcMethod<typeof S0, { readonly v: 0 }>
  readonly m1: HeraRpcMethod<typeof S1, { readonly v: 1 }>
  readonly m2: HeraRpcMethod<typeof S2, { readonly v: 2 }>
  readonly m3: HeraRpcMethod<typeof S3, { readonly v: 3 }>
  readonly m4: HeraRpcMethod<typeof S4, { readonly v: 4 }>
  readonly m5: HeraRpcMethod<typeof S5, { readonly v: 5 }>
  readonly m6: HeraRpcMethod<typeof S6, { readonly v: 6 }>
  readonly m7: HeraRpcMethod<typeof S7, { readonly v: 7 }>
  readonly m8: HeraRpcMethod<typeof S8, { readonly v: 8 }>
  readonly m9: HeraRpcMethod<typeof S9, { readonly v: 9 }>
  readonly m10: HeraRpcMethod<typeof S10, { readonly v: 10 }>
  readonly m11: HeraRpcMethod<typeof S11, { readonly v: 11 }>
  readonly m12: HeraRpcMethod<typeof S12, { readonly v: 12 }>
  readonly m13: HeraRpcMethod<typeof S13, { readonly v: 13 }>
  readonly m14: HeraRpcMethod<typeof S14, { readonly v: 14 }>
  readonly m15: HeraRpcMethod<typeof S15, { readonly v: 15 }>
  readonly m16: HeraRpcMethod<typeof S16, { readonly v: 16 }>
  readonly m17: HeraRpcMethod<typeof S17, { readonly v: 17 }>
  readonly m18: HeraRpcMethod<typeof S18, { readonly v: 18 }>
  readonly m19: HeraRpcMethod<typeof S19, { readonly v: 19 }>
}

type LargeServiceClient = HeraRpcClient<LargeServiceRpc>

export function makeLargeThunkClient(binding: LargeServiceRpc): LargeServiceClient {
  return Hera.rpcClient(() => binding, {
    service: "notebook",
    onTransportError: ({ method, retryable, errorName }) => {
      void method
      void retryable
      void errorName
    },
  })
}

class RpcMissing extends HeraError.define("RpcMissing", { code: "not_found" }) {}
type UnavailableCodeOf<Service extends string> = Extract<
  HeraRpcFailOf<RpcMissing, undefined, Service>,
  { readonly status: 503 }
>["code"]

describe("Hera.rpcMethod declared failures", () => {
  // admits: algorithmic: the slug rule exists twice, in HeraRpcFailOf and in normalizeServiceSlug; if they drift, a contract names a 503 code the wire never carries. The literals are typed by the first and compared with the second.
  it("types the unavailable code a service answers", async () => {
    const codes: { readonly [S in "accounts" | "linear-agent" | "@scope/My  Service!" | "_v2_" | "--"]: UnavailableCodeOf<S> } = {
      accounts: "accounts_unavailable",
      "linear-agent": "linear_agent_unavailable",
      "@scope/My  Service!": "scope_my_service_unavailable",
      _v2_: "v2_unavailable",
      "--": "service_unavailable",
    }
    for (const [service, code] of Object.entries(codes)) {
      const wire = await Hera.rpcMethod("die", { service, handler: () => Effect.die("boom") })()
      expect(wire).toMatchObject({ ok: false, status: 503, code })
    }
  })
})

describe("Hera.rpcMethod error fields", () => {
  // admits: algorithmic: a Map in an error's fields used to flatten to {}; now its entries cross the wire, past the top-level key rule in sanitizeErrorFields. No type says which Map keys name a secret.
  it("masks a secret-named Map entry at any depth, and leaves a success value's Map alone", async () => {
    const entries = () => new Map([["apiKey", "raw-value"], ["region", "eu"]])
    const refuse = Hera.rpcMethod({
      name: "Relay.refuse",
      service: "relay",
      handler: () =>
        Effect.fail(
          HeraError.notFound("Not found", { fields: { direct: entries(), nested: { list: [entries()] } } })
        ),
    })
    const wire = structuredClone(await refuse())
    expect(wire.ok).toBe(false)
    if (!wire.ok) {
      const masked = new Map([["apiKey", "[REDACTED]"], ["region", "eu"]])
      expect(wire.fields).toEqual({ direct: masked, nested: { list: [masked] } })
    }

    const answer = Hera.rpcMethod({ name: "Relay.answer", service: "relay", handler: () => Effect.succeed(entries()) })
    expect(await answer()).toEqual({ ok: true, value: entries() })
  })
})

describe("Hera.rpcClient over a workerd RPC stub", () => {
  // A workerd service-binding stub answers every property with another remote stub, so
  // `stub.submit.apply` is a remote method named "apply", not `Function.prototype.apply`. The fake
  // reproduces that: any property of the method is a function that rejects like workerd does.
  function workerdStub(impl: (input: unknown) => Promise<unknown>) {
    const method = new Proxy(impl, {
      get: (_target, prop) => () =>
        Promise.reject(new TypeError(`The RPC receiver does not implement the method "${String(prop)}".`)),
    })
    return new Proxy({}, { get: (_t, prop) => (prop === "submit" ? method : undefined) }) as {
      submit: (input: unknown) => Promise<unknown>
    }
  }

  it("invokes the stub's method itself, never a property of it", async () => {
    const stub = workerdStub(async (input) => ({ ok: true, value: { echoed: input } }))
    const client = Hera.rpcClient(() => stub, { service: "notebook" })
    const out = await Effect.runPromise(client.submit({ a: 1 }))
    expect(out).toEqual({ echoed: { a: 1 } })
  })

  // admits: When a service has >= 17 distinct Schema.Struct RPC inputs and Hera.rpcClient(() => binding) is returned as an aliased HeraRpcClient<Service>, non-distributive T[K] conditionals in HeraRpcClient<T>.call intersect all parameter tuples into a 2^N cross-product union that fails with TS2590 and cannot dispatch .call(method, input); no ast-grep rule can evaluate TypeScript's cross-product union limit.
  it("infers Hera.rpcClient(() => binding) and dispatches .call across >= 17 distinct input schemas without TS2590", async () => {
    const fakeBinding = new Proxy(
      {},
      {
        get: (_target, prop) => async (input: Record<string, unknown>) => ({
          ok: true,
          value: { v: Number(String(prop).slice(1)), echoed: input[`f${String(prop).slice(1)}`] },
        }),
      }
    ) as LargeServiceRpc

    const client = makeLargeThunkClient(fakeBinding)
    const viaDirect = await Effect.runPromise(
      client.m17({ orgId: SAMPLE_IDS.orgId, actor: { kind: "service" }, f17: "seventeen" })
    )
    const viaCall = await Effect.runPromise(
      client.call("m19", { orgId: SAMPLE_IDS.orgId, actor: { kind: "service" }, f19: "nineteen" })
    )
    expect(viaDirect).toEqual({ v: 17, echoed: "seventeen" })
    expect(viaCall).toEqual({ v: 19, echoed: "nineteen" })
  })
})

describe("Hera.rpcMethod with a logger in spec.layer", () => {
  // admits: integration: the ctx layer shadowing the spec's logger (its sink, fields and redaction lost),
  // or the logger's own org outliving a tenant call; layer order and slots are runtime values
  it.each([
    ["a tenant call", { orgId: SAMPLE_IDS.orgId }, SAMPLE_IDS.orgId],
    ["a call with no tenant", {}, "org_bound_by_logger"],
  ])("writes %s through it, under the call's ids", async (_label, input, orgId) => {
    const lines: Array<LogEntry> = []
    const logger = createHeraLogger({
      service: "relay",
      orgId: "org_bound_by_logger",
      requestId: "req_bound_by_logger",
      fields: { product: "relay" },
      secretShapes: [/zz_[a-z]+/],
      sink: (_line, entry) => void lines.push(entry),
    })
    const method = Hera.rpcMethod({
      name: "log",
      service: "relay",
      layer: logger.layer,
      handler: () =>
        Effect.gen(function* () {
          yield* (yield* HeraLoggerService).info("relay.handled", { note: "saw zz_secret" })
          return true
        }),
    })

    const wire = await method(input, { requestId: SAMPLE_IDS.requestId })

    expect(wire).toEqual({ ok: true, value: true })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      msg: "relay.handled",
      product: "relay",
      note: "saw [REDACTED]",
      request_id: SAMPLE_IDS.requestId,
      org_id: orgId,
    })
  })
})

describe("Hera.rpcMethod onDefect in-fiber correlation", () => {
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
  const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`
  const W3C_SPAN = /^[0-9a-f]{16}$/

  // admits: integration: exercises Hera.rpcMethod -> Effect.onExit -> HeraEventLogger.sync -> readFiberAmbient -> HeraTelemetry OTLP span/log capture across tenant-input, trailing __heraRpcMeta caller hints, sync handler throws, and spec.layer construction defects; fiber slot liveness and span exit ordering are runtime properties no type or AST rule can check.
  it("runs onDefect inside the calling fiber so .sync lines carry request_id, org_id, trace_id, span_id and OTLP log capture across tenant calls, caller-hint calls, sync throws, and spec.layer defects", async () => {
    const sinkEntries: Array<LogEntry> = []
    const defectLogs: Array<HeraBoundaryDefectLog> = []
    const fibersSeen: Array<boolean> = []
    const logger = createHeraLogger({
      service: "relay",
      events: ["relay.rpc_defect"] as const,
      teeSinkWhenCaptured: true,
      sink: (_line, entry) => void sinkEntries.push(entry),
    })

    // 1. Tenant-input call dying via Effect.die under HeraTelemetry
    const tel = HeraTest.telemetry()
    const tenantMethod = Hera.rpcMethod({
      name: "crash",
      service: "relay",
      telemetry: tel.hook,
      input: Schema.Struct({
        orgId: OrgId,
        mode: Schema.Literals(["die", "domain"]),
      }),
      onDefect: (entry) => {
        fibersSeen.push(Fiber.getCurrent() !== undefined)
        defectLogs.push(entry)
        logger.sync.error("relay.rpc_defect", {
          operation: entry.operation,
          defect_kind: entry.defect_kind,
          defect_name: entry.defect_name,
        })
      },
      handler: (input) =>
        input.mode === "domain"
          ? Effect.fail(HeraError.notFound("Not found"))
          : Effect.die(new Error("INTERNAL_SQLITE_DEFECT")),
    })

    // Expected catalogued errors and invalid inputs must never fire onDefect
    const domainRes = await tenantMethod(
      { orgId: SAMPLE_IDS.orgId, mode: "domain" },
      { requestId: SAMPLE_IDS.requestId, traceparent: TRACEPARENT }
    )
    expect(domainRes.ok).toBe(false)
    const invalidRes = await tenantMethod({
      orgId: "bad" as unknown as OrgId,
      mode: "die",
    })
    expect(invalidRes.ok).toBe(false)
    expect(defectLogs).toHaveLength(0)
    expect(sinkEntries).toHaveLength(0)

    const dieWire = await tenantMethod(
      { orgId: SAMPLE_IDS.orgId, mode: "die" },
      { requestId: SAMPLE_IDS.requestId, traceparent: TRACEPARENT }
    )
    await tel.settle()

    expect(dieWire).toMatchObject({
      ok: false,
      status: 503,
      code: "relay_unavailable",
      requestId: SAMPLE_IDS.requestId,
    })
    expect(fibersSeen).toEqual([true])
    expect(defectLogs).toHaveLength(1)
    expect(sinkEntries).toHaveLength(1)

    expect(tel.spans().map((s) => s.statusCode)).toEqual([0, 0, 2])
    const exportedSpan = tel.spans()[2]
    expect(exportedSpan).toBeDefined()
    expect(exportedSpan?.name).toBe("rpc.relay.crash")
    expect(exportedSpan?.traceId).toBe(TRACE_ID)

    expect(sinkEntries[0]).toMatchObject({
      event: "relay.rpc_defect",
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      trace_id: TRACE_ID,
      span_id: exportedSpan?.spanId,
      span: "rpc.relay.crash",
    })
    expect(sinkEntries[0]?.span_id).toMatch(W3C_SPAN)

    const otlpLogs = tel.logs()
    expect(otlpLogs).toHaveLength(1)
    expect(otlpLogs[0]).toMatchObject({
      body: "relay.rpc_defect",
      traceId: TRACE_ID,
      spanId: exportedSpan?.spanId,
      attributes: expect.objectContaining({
        request_id: SAMPLE_IDS.requestId,
        org_id: SAMPLE_IDS.orgId,
      }),
    })

    // 2. Trailing __heraRpcMeta caller-hint call (no tenantCtx) with synchronous handler throw
    const syncThrowMethod = Hera.rpcMethod({
      name: "syncThrow",
      service: "relay",
      onDefect: () => {
        fibersSeen.push(Fiber.getCurrent() !== undefined)
        logger.sync.error("relay.rpc_defect")
      },
      handler: () => {
        throw new Error("SYNC_HANDLER_THROW")
      },
    })
    const invokeRaw = syncThrowMethod as unknown as (
      ...args: ReadonlyArray<unknown>
    ) => Promise<unknown>
    const syncWire = await invokeRaw({
      __heraRpcMeta: true,
      requestId: SAMPLE_IDS.requestId,
      orgId: SAMPLE_IDS.orgId,
      actorId: SAMPLE_IDS.actorId,
      traceparent: TRACEPARENT,
    })
    expect(syncWire).toMatchObject({
      ok: false,
      status: 503,
      code: "relay_unavailable",
    })
    expect(fibersSeen).toEqual([true, true])
    expect(sinkEntries[1]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      actor_id: SAMPLE_IDS.actorId,
      trace_id: TRACE_ID,
      span: "rpc.relay.syncThrow",
    })
    expect(sinkEntries[1]?.span_id).toMatch(W3C_SPAN)

    // 3. spec.layer construction defect before inner rpcCtxLayer runs
    const dyingLayer = Layer.effectDiscard(
      Effect.die(new Error("LAYER_CONSTRUCTION_DEFECT"))
    )
    const layerDefectMethod = Hera.rpcMethod({
      name: "layerCrash",
      service: "relay",
      layer: dyingLayer,
      onDefect: (entry) => {
        fibersSeen.push(Fiber.getCurrent() !== undefined)
        defectLogs.push(entry)
        logger.sync.error("relay.rpc_defect")
      },
      handler: () => Effect.succeed("unreachable"),
    })
    const layerWire = await layerDefectMethod(
      { orgId: SAMPLE_IDS.orgId },
      { requestId: SAMPLE_IDS.requestId, traceparent: TRACEPARENT }
    )
    expect(layerWire).toMatchObject({
      ok: false,
      status: 503,
      code: "relay_unavailable",
    })
    expect(fibersSeen).toEqual([true, true, true])
    expect(defectLogs).toHaveLength(2)
    expect(sinkEntries[2]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: SAMPLE_IDS.orgId,
      trace_id: TRACE_ID,
      span: "rpc.relay.layerCrash",
    })
    expect(sinkEntries[2]?.span_id).toMatch(W3C_SPAN)

    // 4. spec.layer logger correlation (orgId + bound fields) reaches .sync in onDefect when the call has no tenant
    const specLogger = createHeraLogger({
      service: "relay",
      orgId: "org_bound_by_layer",
      fields: { product: "relay" },
    })
    const specLoggerCrash = Hera.rpcMethod({
      name: "specLoggerCrash",
      service: "relay",
      layer: specLogger.layer,
      onDefect: () => {
        fibersSeen.push(Fiber.getCurrent() !== undefined)
        logger.sync.error("relay.rpc_defect")
      },
      handler: () => Effect.die(new Error("HANDLER_DEFECT_UNDER_SPEC_LOGGER")),
    })
    const specLoggerWire = await specLoggerCrash(
      {},
      { requestId: SAMPLE_IDS.requestId, traceparent: TRACEPARENT }
    )
    expect(specLoggerWire).toMatchObject({
      ok: false,
      status: 503,
      code: "relay_unavailable",
    })
    expect(fibersSeen).toEqual([true, true, true, true])
    expect(sinkEntries[3]).toMatchObject({
      request_id: SAMPLE_IDS.requestId,
      org_id: "org_bound_by_layer",
      product: "relay",
      trace_id: TRACE_ID,
      span: "rpc.relay.specLoggerCrash",
    })
    expect(sinkEntries[3]?.span_id).toMatch(W3C_SPAN)
  })

  // admits: algorithmic: verifies onDefect throw isolation preserves the closed 503 <service>_unavailable wire POJO and the handler's rpc.<service>.<method> errored span status rather than rejecting the RPC promise or combining finalizer causes.
  it("traps a throwing onDefect callback without rejecting across JS RPC or erasing the handler defect on the span", async () => {
    class PrimaryHandlerDefect extends Error {
      override readonly name = "PrimaryHandlerDefect"
    }
    const tel = HeraTest.telemetry()
    const method = Hera.rpcMethod({
      name: "throwInReporter",
      service: "relay",
      telemetry: tel.hook,
      onDefect: () => {
        throw new Error("REPORTER_CALLBACK_SECRET_FAILURE")
      },
      handler: () => Effect.die(new PrimaryHandlerDefect("SECRET_DB_STATE")),
    })

    const wire = await method(
      { orgId: SAMPLE_IDS.orgId },
      { requestId: SAMPLE_IDS.requestId }
    )
    await tel.settle()

    expect(wire).toEqual({
      ok: false,
      status: 503,
      code: "relay_unavailable",
      error: "relay_unavailable",
      message: "Upstream service unavailable",
      requestId: SAMPLE_IDS.requestId,
    })
    expect(JSON.stringify(wire)).not.toContain("REPORTER_CALLBACK_SECRET_FAILURE")
    const span = tel.spans().find((s) => s.name === "rpc.relay.throwInReporter")
    expect(span?.statusCode).toBe(2)
    expect(JSON.stringify(span)).not.toContain("REPORTER_CALLBACK_SECRET_FAILURE")
  })
})

const needsAuthed = Effect.map(HeraAuthedCtx, (ctx) => ctx.orgId)
const needsAuthedResponse = Effect.map(needsAuthed, (orgId) => new Response(orgId))

/** Type-level: no RPC call provides `HeraAuthedCtx`. Never invoked. */
export function assertRpcHandlerEnvGates(unknownEnv: Effect.Effect<string, never, unknown>): void {
  // @ts-expect-error rpcMethod refuses a handler requiring HeraAuthedCtx
  Hera.rpcMethod("authed", { handler: () => needsAuthed })
  // @ts-expect-error the object form refuses it too
  Hera.rpcMethod({ name: "authed", handler: () => needsAuthed })
  // @ts-expect-error a union containing HeraAuthedCtx is refused
  Hera.rpcMethod("union", { handler: () => Effect.all([needsAuthed, HeraTenantCtx]) })
  // @ts-expect-error unconstrained unknown could hide HeraAuthedCtx
  Hera.rpcMethod("unknown", { handler: () => unknownEnv })
  // @ts-expect-error httpRpcMethod refuses a handler requiring HeraAuthedCtx
  Hera.httpRpcMethod("authed", { handler: () => needsAuthedResponse })
}

// admits: integration — the layer a real rpcMethod call builds must match its handler type; no type sees layer contents.
it("rpcMethod provides HeraTenantCtx and no HeraAuthedCtx", async () => {
  const method = Hera.rpcMethod("whoami", {
    handler: () =>
      Effect.gen(function* () {
        const authed = yield* Effect.serviceOption(HeraAuthedCtx)
        const tenant = yield* HeraTenantCtx
        return { authed: authed._tag, orgId: tenant.orgId }
      }),
  })
  expect(await method(undefined, { orgId: SAMPLE_IDS.orgId })).toEqual({
    ok: true,
    value: { authed: "None", orgId: SAMPLE_IDS.orgId },
  })
})
