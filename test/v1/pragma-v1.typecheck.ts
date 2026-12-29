// Root tsconfig (`exactOptionalPropertyTypes: true` + `noUncheckedIndexedAccess: true` + `strict: true`)
// compile-time type checks for `@sibylline-labs/hera/v1` forgery, envelope mismatch, and cast-free bffClient.
// Checked by `tsc --noEmit` (not a runtime vitest test file).
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
  OPAQUE_HTTP_RAW_SRN,
  bffClient,
  defineClient,
  defineDoor,
  defineEnvelope,
  defineObject,
  queueClient,
  wrapOpaqueHttpRaw,
  type BffFetcher,
  type BffResult,
  type EnvelopeOf,
  type ExternalAnchor,
  type OpaqueHttpRaw,
  type QueueWireMessage,
  type StateOf,
} from "../../src/server/v1/index"

const Session = defineObject({
  id: "srn:obj:acme/session@1",
  states: {
    cookie: { kind: "entry" },
    presented: { kind: "entry" },
    ctx: { kind: "minted", owner: "srn:svc:acme-accounts" },
  },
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

const OrderReceipt = defineObject({
  id: "srn:obj:acme/order-receipt@1",
  states: {
    issued: { kind: "minted", owner: "srn:svc:acme-orders", terminal: true },
  },
})

const PortalResultEnv = defineEnvelope({ id: "srn:wire:acme/portal-result@1" })
const ProductReplyEnv = defineEnvelope({ id: "srn:wire:acme/product-reply@1" })

type SessionCookie = StateOf<typeof Session, "cookie", string>
type PresentedSession = StateOf<typeof Session, "presented", { readonly cookie: SessionCookie }>
type ProductCtx = StateOf<
  typeof Session,
  "ctx",
  { readonly orgId: string; readonly actorId: string }
>
type ReceivedPortalMe = StateOf<typeof PortalMe, "received">
type OrderReceiptIssued = StateOf<typeof OrderReceipt, "issued", { readonly orderId: string }>
type PortalResult<T> = EnvelopeOf<typeof PortalResultEnv, BffResult<T>>
type ProductReply<T> = EnvelopeOf<typeof ProductReplyEnv, BffResult<T>>

export function assertExactOptionalV1TypeGuards(getBinding: () => BffFetcher | undefined): void {
  const cookie: SessionCookie = Session.wrap("cookie", "sid=1")
  const presented: PresentedSession = Session.wrap("presented", { cookie })
  const me: ReceivedPortalMe = PortalMe.wrap("received", {
    orgId: "org_1",
    email: "user@example.test",
  })
  const rawHttp: OpaqueHttpRaw<Request> = wrapOpaqueHttpRaw(
    new Request("https://proxy.example.test/")
  )

  // @ts-expect-error cannot wrap minted state "ctx"
  void (() => Session.wrap("ctx", { orgId: "org_1", actorId: "usr_1" }))
  const acceptCtx = (ctx: ProductCtx): string => ctx.orgId
  // @ts-expect-error raw unbranded object cannot satisfy minted ProductCtx
  void (() => acceptCtx({ orgId: "org_1", actorId: "usr_1" }))
  // @ts-expect-error entry state PresentedSession cannot satisfy minted ProductCtx
  void (() => acceptCtx(presented))

  const ordersDoor = defineDoor({
    door: "srn:door:acme-orders/submit",
    exposure: "binding",
    via: "binding",
    accepts: [Session.srn("ctx")],
    returns: [OrderReceipt.srn("issued")],
    envelope: ProductReplyEnv.id,
    calls: {
      submit: (ctx: ProductCtx): Effect.Effect<ProductReply<OrderReceiptIssued>> =>
        Effect.succeed(
          ProductReplyEnv.brand({ ok: true, value: { orderId: ctx.orgId } as OrderReceiptIssued })
        ),
    },
  })
  // @ts-expect-error entry state PresentedSession cannot call minted-requiring defineDoor
  void (() => ordersDoor.calls.submit(presented))
  // @ts-expect-error opaque http/raw entry cannot call minted-requiring defineDoor
  void (() => ordersDoor.calls.submit(rawHttp))

  const ordersClient = defineClient({
    from: "srn:door:acme-gateway/bff",
    to: "srn:door:acme-orders/submit",
    in: [Session.srn("ctx")],
    out: [OrderReceipt.srn("issued")],
    envelope: ProductReplyEnv.id,
    calls: {
      submit: (ctx: ProductCtx): Effect.Effect<ProductReply<OrderReceiptIssued>> =>
        ordersDoor.calls.submit(ctx),
    },
  })
  // @ts-expect-error entry state PresentedSession cannot call minted-requiring defineClient
  void (() => ordersClient.calls.submit(presented))

  const proxyDoor = defineDoor({
    door: "srn:door:acme-proxy/ingress",
    accepts: [OPAQUE_HTTP_RAW_SRN],
    calls: { forward: (req: OpaqueHttpRaw<Request>): OpaqueHttpRaw<Request> => req },
  })
  void proxyDoor.calls.forward(rawHttp)

  const curried = bffClient<typeof PortalResultEnv>()({
    from: "srn:door:acme-dash/app",
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (session: SessionCookie): Effect.Effect<PortalResult<ReceivedPortalMe>> =>
        send<ReceivedPortalMe>({ method: "GET", path: "/v1/portal/me", cookie: session }),
    }),
  })
  const curriedOut: Effect.Effect<PortalResult<ReceivedPortalMe>> = curried.me(cookie)

  const single = bffClient({
    from: "srn:door:acme-dash/app",
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (session: SessionCookie): Effect.Effect<PortalResult<ReceivedPortalMe>> =>
        send<ReceivedPortalMe, typeof PortalResultEnv>({
          method: "GET",
          path: "/v1/portal/me",
          cookie: session,
        }),
    }),
  })
  const singleOut: Effect.Effect<PortalResult<ReceivedPortalMe>> = single.me(cookie)

  void (() =>
    bffClient({
      to: "srn:door:acme-gateway/dash-bff",
      getBinding,
      // @ts-expect-error mixing PortalResultEnv and ProductReplyEnv in one bffClient
      calls: (send) => ({
        a: (): Effect.Effect<PortalResult<ReceivedPortalMe>> =>
          send<ReceivedPortalMe, typeof PortalResultEnv>({ method: "GET", path: "/a" }),
        b: (): Effect.Effect<ProductReply<ReceivedPortalMe>> =>
          send<ReceivedPortalMe, typeof ProductReplyEnv>({ method: "GET", path: "/b" }),
      }),
    }))

  const qClient = queueClient({
    to: "srn:res:cloudflare/queue/orders",
    via: "queue:push",
    in: [Session.srn("ctx")],
  })
  const qBinding = { send: async (_m: QueueWireMessage) => undefined }
  // @ts-expect-error entry state presented cannot be sent under minted session#ctx@1
  void (() => qClient.send(qBinding, Session.srn("ctx"), presented))

  // @ts-expect-error external srn:res: anchor requires probe
  const missingProbe: ExternalAnchor = { srn: "srn:res:idp/jwks/main" }
  void [me, curriedOut, singleOut, missingProbe]
}
