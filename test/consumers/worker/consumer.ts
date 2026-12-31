import "@total-typescript/ts-reset"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
  Hera,
  HeraAuthedCtx,
  HeraCtx,
  HeraError,
  HeraPublicCtx,
  type HeraRoute,
  type HeraRpcClient,
  type HeraRpcMethod,
  HeraTenantCtx,
  OrgId,
} from "@sibylline-labs/hera"
export * as root from "@sibylline-labs/hera"
export * as durableObject from "@sibylline-labs/hera/durable-object"
export * as server from "@sibylline-labs/hera/server"
export * as worker from "@sibylline-labs/hera/worker"
export * as agentTelemetry from "@sibylline-labs/hera/agent/telemetry"
export * as agent from "@sibylline-labs/hera/agent"
export * as v1 from "@sibylline-labs/hera/v1"

const C0 = Schema.Struct({ orgId: OrgId, f0: Schema.String })
const C1 = Schema.Struct({ orgId: OrgId, f1: Schema.String })
const C2 = Schema.Struct({ orgId: OrgId, f2: Schema.String })
const C3 = Schema.Struct({ orgId: OrgId, f3: Schema.String })
const C4 = Schema.Struct({ orgId: OrgId, f4: Schema.String })
const C5 = Schema.Struct({ orgId: OrgId, f5: Schema.String })
const C6 = Schema.Struct({ orgId: OrgId, f6: Schema.String })
const C7 = Schema.Struct({ orgId: OrgId, f7: Schema.String })
const C8 = Schema.Struct({ orgId: OrgId, f8: Schema.String })
const C9 = Schema.Struct({ orgId: OrgId, f9: Schema.String })
const C10 = Schema.Struct({ orgId: OrgId, f10: Schema.String })
const C11 = Schema.Struct({ orgId: OrgId, f11: Schema.String })
const C12 = Schema.Struct({ orgId: OrgId, f12: Schema.String })
const C13 = Schema.Struct({ orgId: OrgId, f13: Schema.String })
const C14 = Schema.Struct({ orgId: OrgId, f14: Schema.String })
const C15 = Schema.Struct({ orgId: OrgId, f15: Schema.String })
const C16 = Schema.Struct({ orgId: OrgId, f16: Schema.String })
const C17 = Schema.Struct({ orgId: OrgId, f17: Schema.String })
const C18 = Schema.Struct({ orgId: OrgId, f18: Schema.String })
const C19 = Schema.Struct({ orgId: OrgId, f19: Schema.String })

export type ConsumerLargeRpc = {
  readonly m0: HeraRpcMethod<typeof C0, { readonly ok: 0 }>
  readonly m1: HeraRpcMethod<typeof C1, { readonly ok: 1 }>
  readonly m2: HeraRpcMethod<typeof C2, { readonly ok: 2 }>
  readonly m3: HeraRpcMethod<typeof C3, { readonly ok: 3 }>
  readonly m4: HeraRpcMethod<typeof C4, { readonly ok: 4 }>
  readonly m5: HeraRpcMethod<typeof C5, { readonly ok: 5 }>
  readonly m6: HeraRpcMethod<typeof C6, { readonly ok: 6 }>
  readonly m7: HeraRpcMethod<typeof C7, { readonly ok: 7 }>
  readonly m8: HeraRpcMethod<typeof C8, { readonly ok: 8 }>
  readonly m9: HeraRpcMethod<typeof C9, { readonly ok: 9 }>
  readonly m10: HeraRpcMethod<typeof C10, { readonly ok: 10 }>
  readonly m11: HeraRpcMethod<typeof C11, { readonly ok: 11 }>
  readonly m12: HeraRpcMethod<typeof C12, { readonly ok: 12 }>
  readonly m13: HeraRpcMethod<typeof C13, { readonly ok: 13 }>
  readonly m14: HeraRpcMethod<typeof C14, { readonly ok: 14 }>
  readonly m15: HeraRpcMethod<typeof C15, { readonly ok: 15 }>
  readonly m16: HeraRpcMethod<typeof C16, { readonly ok: 16 }>
  readonly m17: HeraRpcMethod<typeof C17, { readonly ok: 17 }>
  readonly m18: HeraRpcMethod<typeof C18, { readonly ok: 18 }>
  readonly m19: HeraRpcMethod<typeof C19, { readonly ok: 19 }>
}

export type ConsumerLargeClient = HeraRpcClient<ConsumerLargeRpc>

export function makeConsumerLargeClient(binding: ConsumerLargeRpc): ConsumerLargeClient {
  return Hera.rpcClient(() => binding, {
    service: "notebook",
    onTransportError: ({ method, retryable, errorName }) => {
      void method
      void retryable
      void errorName
    },
  })
}

export function assertConsumerPublicRouteSpecGates(): ReadonlyArray<HeraRoute<Response>> {
  const health = Hera.publicRoute({
    name: "notebook.health",
    method: "GET",
    path: "/healthz",
    handler: () => Effect.succeed(new Response("ok")),
  })
  const publicEcho = Hera.publicRoute({
    name: "notebook.public",
    method: "GET",
    path: "/public",
    handler: () =>
      Effect.gen(function* () {
        const pub = yield* HeraPublicCtx
        return new Response(pub.requestId)
      }),
  })
  const ctxEcho = Hera.publicRoute({
    name: "notebook.ctx",
    method: "GET",
    path: "/ctx",
    handler: () =>
      Effect.gen(function* () {
        const ctx = yield* HeraCtx
        return new Response(ctx.requestId)
      }),
  })
  void [publicEcho, ctxEcho]

  const needsTenant = () =>
    Effect.gen(function* () {
      const ctx = yield* HeraTenantCtx
      return new Response(ctx.orgId)
    })
  const needsAuthed = () =>
    Effect.gen(function* () {
      const ctx = yield* HeraAuthedCtx
      return new Response(ctx.orgId)
    })

  // @ts-expect-error tenant handler must not compile on spec-form publicRoute under consumer tsconfig
  Hera.router([Hera.publicRoute({ name: "leak.tenant", method: "GET", path: "/x", handler: needsTenant })])

  // @ts-expect-error authed handler must not compile on spec-form publicRoute under consumer tsconfig
  Hera.router([Hera.publicRoute({ name: "leak.authed", method: "GET", path: "/y", handler: needsAuthed })])

  // @ts-expect-error no route provides HeraAuthedCtx: spec-form authedRoute refuses it under consumer tsconfig
  Hera.router([Hera.authedRoute({ name: "leak.authedRoute", method: "GET", path: "/z", handler: needsAuthed })])

  // @ts-expect-error no RPC call provides HeraAuthedCtx: rpcMethod refuses it under consumer tsconfig
  Hera.rpcMethod("leak.rpc", { handler: needsAuthed })

  return [health]
}

export function assertConsumerRpcClientRawResponse(binding: {
  portal(request: Request): Promise<Response>
  portalNotFound(request: Request): Promise<Response & { readonly ok: false }>
}): {
  readonly direct: Effect.Effect<Response, HeraError, never>
  readonly viaCall: Effect.Effect<Response, HeraError, never>
  readonly narrowed: Effect.Effect<Response & { readonly ok: false }, HeraError, never>
} {
  const client = Hera.rpcClient(() => binding, { service: "accounts" })
  const req = new Request("https://portal.example.test/me")
  return {
    direct: client.portal(req),
    viaCall: client.call("portal", req),
    narrowed: client.portalNotFound(req),
  }
}

export function assertConsumerFnSpecHandlerParams(): void {
  const Payload = Schema.Struct({ count: Schema.Number })
  interface Env {
    readonly ARCHIVE: string
  }

  const consumer = Hera.queueConsumer({
    name: "consumer.archive",
    schema: Payload,
    handler: Hera.fn("consumer.archive")(function* (batch, env: Env) {
      // @ts-expect-error batch is HeraQueueBatch<{ readonly count: number }>, never any
      const badBatch: number = batch
      const count: number | undefined = batch.messages[0]?.body.count
      void [badBatch, count, env.ARCHIVE]
      return yield* Effect.void
    }),
  })

  const pub = Hera.publicRoute({
    method: "POST",
    path: "/items",
    body: Payload,
    handler: Hera.fn("consumer.pub")(function* (ctx) {
      // @ts-expect-error ctx is HeraPublicRouteContext<...>, never any
      const badCtx: number = ctx
      void badCtx
      return yield* Effect.succeed({ count: ctx.body.count })
    }),
  })

  const authed = Hera.authedRoute({
    method: "POST",
    path: "/tenant/items",
    body: Payload,
    handler: Hera.fn("consumer.authed")(function* (ctx) {
      // @ts-expect-error ctx is HeraAuthedRouteContext<...>, never any
      const badCtx: number = ctx
      void badCtx
      return yield* Effect.succeed({ count: ctx.body.count, orgId: ctx.orgId })
    }),
  })

  const rpc = Hera.rpcMethod("ping", {
    handler: Hera.fn("consumer.rpc")(function* (input, ctx) {
      // @ts-expect-error schemaless input is unknown, never any
      const badIn: number = input
      // @ts-expect-error ctx is HeraRpcHandlerContext, never any
      const badCtx: number = ctx
      void [badIn, badCtx]
      return yield* Effect.succeed("pong")
    }),
  })

  void [consumer, pub, authed, rpc]
}



