// Compile-time contextual parameter typing checks for `Hera.fn` generators, direct functions,
// and pipeable transforms passed to spec builders (`queueConsumer`, `publicRoute`, `authedRoute`,
// `rpcMethod`, `HeraCli.verb`, `HeraCli.on`, `HeraCache.make`).
// Checked by root `tsc --noEmit` (`bun run typecheck` and `bun run lint`); outside `*.test.ts`
// so `@ts-expect-error` assertions live at the type rung rather than inside runtime test bodies.
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import {
  Hera,
  type HeraAuthorityCtx,
  HeraAuthorityVerifier,
  HeraCache,
  type HeraCacheInstance,
  HeraPublicCtx,
  type HeraQueueConsumer,
  HeraTenantCtx,
} from "../src/index.js"
import {
  type ErisError,
  HeraCli,
  type HeraCliCtxShape,
} from "../src/cli/index.js"

const Item = Schema.Struct({ count: Schema.Number })
const Query = Schema.Struct({ page: Schema.String })
interface WorkerEnv {
  readonly BUCKET: string
}
class ExtraSvc extends Context.Service<ExtraSvc, { readonly label: string }>()(
  "typetest/ExtraSvc"
) {}

declare const routeVerifier: Layer.Layer<HeraAuthorityVerifier>
declare const cliVerifier: Layer.Layer<HeraAuthorityVerifier, ErisError>
declare const extraLayer: Layer.Layer<ExtraSvc, ErisError, never>

// --- Positive cases (must compile without manual parameter annotations) ---

export const queueWithSchema1Arg: HeraQueueConsumer<unknown> = Hera.queueConsumer({
  name: "Events.archive",
  schema: Item,
  handler: Hera.fn("Events.archive")(function* (batch) {
    const first: number | undefined = batch.messages[0]?.body.count
    void first
    return yield* Effect.void
  }),
})

export const queueWithSchemaAndAnnotatedEnv: HeraQueueConsumer<WorkerEnv> = Hera.queueConsumer({
  name: "Events.archiveEnv",
  schema: Item,
  handler: Hera.fn("Events.archiveEnv")(function* (batch, env: WorkerEnv) {
    const first: number | undefined = batch.messages[0]?.body.count
    const bucket: string = env.BUCKET
    void [first, bucket]
    return yield* Effect.void
  }),
})

export const queuePipeable = Hera.queueConsumer({
  name: "Events.pipe",
  schema: Item,
  handler: Hera.fn("Events.pipe")(
    function* (batch) {
      const first: number | undefined = batch.messages[0]?.body.count
      void first
      return yield* Effect.void
    },
    (eff, batch) => {
      const queueName: string = batch.queue
      void queueName
      return eff
    }
  ),
})

export const publicRoutePartialSchemas = Hera.publicRoute({
  method: "POST",
  path: "/items",
  query: Query,
  body: Item,
  handler: Hera.fn("Items.create")(function* (ctx) {
    const pub = yield* HeraPublicCtx
    const count: number = ctx.body.count
    const page: string = ctx.query.page
    const params: Readonly<Record<string, string>> = ctx.params
    const headers: Readonly<Record<string, string>> = ctx.headers
    void [params, headers]
    return { count, page, requestId: pub.requestId }
  }),
})

export const authedRoutePartialSchemas = Hera.authedRoute({
  method: "POST",
  path: "/tenant/items",
  body: Item,
  handler: Hera.fn("TenantItems.create")(function* (ctx) {
    const tenant = yield* HeraTenantCtx
    return { count: ctx.body.count, orgId: tenant.orgId, scopes: ctx.scopes }
  }),
})

export const authedRouteWithZeroArgAuthority = Hera.authedRoute({
  method: "POST",
  path: "/tenant/items/approve",
  body: Item,
  authority: {
    verb: "items:approve",
    credential: () => "tok_placeholder",
    verifier: routeVerifier,
  },
  handler: Hera.fn("TenantItems.approve")(function* (ctx, auth) {
    const verb: "items:approve" = auth.verb
    return { count: ctx.body.count, verb }
  }),
})

export const rpcWithInput = Hera.rpcMethod("countItems", {
  input: Item,
  handler: Hera.fn("ItemsRpc.count")(function* (input, ctx) {
    return { count: input.count, service: ctx.service }
  }),
})

export const rpcSchemaless = Hera.rpcMethod({
  name: "healthPing",
  handler: Hera.fn("ItemsRpc.ping")(function* (input, ctx) {
    const unknownInput: unknown = input
    return { seen: unknownInput !== undefined, method: ctx.method }
  }),
})

export const cliVerbWithArgsAndLayer = HeraCli.verb({
  name: "items sync",
  args: Item,
  layer: extraLayer,
  handler: Hera.fn("ItemsCli.sync")(function* (args, ctx) {
    const svc = yield* ExtraSvc
    ctx.stdout(`${svc.label}:${args.count}\n`)
  }),
})

export const cliVerbArgless = HeraCli.verb({
  name: "items status",
  handler: Hera.fn("ItemsCli.status")(function* (args, ctx) {
    const empty: undefined = args
    void empty
    ctx.stdout("ok\n")
    return yield* Effect.void
  }),
})

export const cacheAnnotatedKey: HeraCacheInstance<string, number, never> = HeraCache.make({
  ttlMs: 1000,
  lookup: Hera.fn("ItemsCache.lookup")(function* (key: string) {
    return yield* Effect.succeed(key.length)
  }),
})

// --- Negative cases (every parameter must reject `number` assignment; none may infer as `any`) ---

// 1. queueConsumer with schema, 1-arg generator
Hera.queueConsumer({
  name: "q.schema.1arg",
  schema: Item,
  handler: Hera.fn("q.schema.1arg")(function* (batch) {
    // @ts-expect-error batch is HeraQueueBatch<{ readonly count: number }>, never any
    const bad: number = batch
    void bad
    return yield* Effect.void
  }),
})

// 2. queueConsumer with schema, 2-arg unannotated generator
Hera.queueConsumer({
  name: "q.schema.2arg",
  schema: Item,
  handler: Hera.fn("q.schema.2arg")(function* (batch, env) {
    // @ts-expect-error batch is HeraQueueBatch<{ readonly count: number }>, never any
    const badBatch: number = batch
    // @ts-expect-error unannotated env defaults to unknown, never any
    const badEnv: number = env
    void [badBatch, badEnv]
    return yield* Effect.void
  }),
})

// 3. queueConsumer with schema, unannotated batch + annotated env: WorkerEnv
Hera.queueConsumer({
  name: "q.schema.envAnnotated",
  schema: Item,
  handler: Hera.fn("q.schema.envAnnotated")(function* (batch, env: WorkerEnv) {
    // @ts-expect-error batch is HeraQueueBatch<{ readonly count: number }> even when env is annotated
    const badBatch: number = batch
    void [badBatch, env.BUCKET]
    return yield* Effect.void
  }),
})

// 4. queueConsumer without schema, 1-arg generator
Hera.queueConsumer({
  name: "q.schemaless",
  handler: Hera.fn("q.schemaless")(function* (batch) {
    // @ts-expect-error batch is HeraQueueBatch<unknown>, never any
    const bad: number = batch
    void bad
    return yield* Effect.void
  }),
})

// 5. publicRoute with partial schema (body only)
Hera.publicRoute({
  method: "POST",
  path: "/items",
  body: Item,
  handler: Hera.fn("pub.body")(function* (ctx) {
    // @ts-expect-error ctx is HeraPublicRouteContext<...>, never any
    const bad: number = ctx
    void bad
    return yield* Effect.succeed({ count: ctx.body.count })
  }),
})

// 6. publicRoute with no schemas
Hera.publicRoute({
  method: "GET",
  path: "/health",
  handler: Hera.fn("pub.bare")(function* (ctx) {
    // @ts-expect-error ctx is HeraPublicRouteContext<...>, never any
    const bad: number = ctx
    void bad
    return yield* Effect.succeed({ ok: true })
  }),
})

// 7. authedRoute with partial schema (body only)
Hera.authedRoute({
  method: "POST",
  path: "/authed",
  body: Item,
  handler: Hera.fn("auth.body")(function* (ctx) {
    // @ts-expect-error ctx is HeraAuthedRouteContext<...>, never any
    const bad: number = ctx
    void bad
    return yield* Effect.succeed({ count: ctx.body.count, orgId: ctx.orgId })
  }),
})

// 8. authedRoute with authority (0-arg credential)
Hera.authedRoute({
  method: "POST",
  path: "/authed-authority",
  body: Item,
  authority: { verb: "items:write", credential: () => "tok", verifier: routeVerifier },
  handler: Hera.fn("auth.authority")(function* (ctx, auth) {
    // @ts-expect-error ctx is HeraAuthedRouteContext<...>, never any
    const badCtx: number = ctx
    // @ts-expect-error auth is HeraAuthorityCtx<"items:write">, never any
    const badAuth: number = auth
    void [badCtx, badAuth]
    return yield* Effect.succeed({ ok: true })
  }),
})

// 9. rpcMethod without input schema (2-arg and 1-arg forms)
Hera.rpcMethod("ping", {
  handler: Hera.fn("rpc.schemaless.2arg")(function* (input, ctx) {
    // @ts-expect-error schemaless input is unknown, never any
    const badIn: number = input
    // @ts-expect-error ctx is HeraRpcHandlerContext, never any
    const badCtx: number = ctx
    void [badIn, badCtx]
    return yield* Effect.succeed("pong")
  }),
})

Hera.rpcMethod({
  name: "ping1",
  handler: Hera.fn("rpc.schemaless.1arg")(function* (input, ctx) {
    // @ts-expect-error schemaless input is unknown, never any
    const badIn: number = input
    // @ts-expect-error ctx is HeraRpcHandlerContext, never any
    const badCtx: number = ctx
    void [badIn, badCtx]
    return yield* Effect.succeed("pong")
  }),
})

// 10. HeraCli.verb without args schema (plain and authority-guarded)
HeraCli.verb({
  name: "status",
  handler: Hera.fn("cli.schemaless")(function* (args, ctx) {
    // @ts-expect-error argless verb args is undefined, never any
    const badArgs: number = args
    // @ts-expect-error ctx is HeraCliCtxShape, never any
    const badCtx: number = ctx
    void [badArgs, badCtx]
    return yield* Effect.void
  }),
})

HeraCli.verb({
  name: "status-auth",
  authority: { verb: "status:read", credential: () => "tok", verifier: cliVerifier },
  handler: Hera.fn("cli.schemaless.auth")(function* (args, ctx, auth) {
    // @ts-expect-error argless verb args is undefined, never any
    const badArgs: number = args
    // @ts-expect-error ctx is HeraCliCtxShape, never any
    const badCtx: number = ctx
    // @ts-expect-error auth is HeraAuthorityCtx<"status:read">, never any
    const badAuth: number = auth
    void [badArgs, badCtx, badAuth]
    return yield* Effect.void
  }),
})

// 11. HeraCli.on standalone hook with partially annotated args
const point = HeraCli.hookPoint<{ readonly summary: string }>("yak.submit")
HeraCli.on(
  point,
  Hera.fn("cli.on")(function* (value, args: { readonly project?: string }, ctx) {
    // @ts-expect-error value is { readonly summary: string }, never any
    const badVal: number = value
    // @ts-expect-error ctx is HeraCliCtxShape, never any
    const badCtx: number = ctx
    void [badVal, badCtx, args.project]
    return yield* Effect.succeed(value)
  })
)

// 12. HeraCache.make with unannotated key
HeraCache.make({
  ttlMs: 1000,
  lookup: Hera.fn("cache.unannotated")(function* (key) {
    // @ts-expect-error unannotated key is unknown, never any
    const badKey: number = key
    void badKey
    return yield* Effect.succeed("v")
  }),
})

// Preserve capability & layer gates with Hera.fn generators:
// @ts-expect-error publicRoute refuses HeraTenantCtx from an unannotated Hera.fn generator
Hera.publicRoute({
  body: Item,
  handler: Hera.fn("pub.rejectTenant")(function* (ctx) {
    const tenant = yield* HeraTenantCtx
    return { count: ctx.body.count, orgId: tenant.orgId }
  }),
})

// @ts-expect-error HeraCli.verb refuses unlayered ExtraSvc from an unannotated Hera.fn generator
HeraCli.verb({
  name: "missing-layer-fn",
  handler: Hera.fn("cli.rejectMissingLayer")(function* (_args: undefined, _ctx: HeraCliCtxShape) {
    return yield* ExtraSvc
  }),
})

export type UnusedAuthorityImportGuard = HeraAuthorityCtx<"items:approve">
