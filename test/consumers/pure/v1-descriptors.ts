// Pragma 1.0 pure descriptor type-level forgery & boundary guards under zero ambient types
// (`types: []` + `@total-typescript/ts-reset`). Every `@ts-expect-error` below must fail to compile.
import * as Schema from "effect/Schema"
import {
  OPAQUE_HTTP_RAW_SRN,
  defineClient,
  defineDoor,
  defineEnvelope,
  defineObject,
  wrapOpaqueHttpRaw,
  type EnvelopeOf,
  type ExternalAnchor,
  type OpaqueHttpRaw,
  type StateOf,
} from "@sibylline-labs/hera/v1/descriptors"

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
type PortalWire<T> = EnvelopeOf<typeof PortalResultEnv, { readonly ok: true; readonly value: T }>
type ProductWire<T> = EnvelopeOf<typeof ProductReplyEnv, { readonly ok: true; readonly value: T }>

export function assertPureDescriptorForgeryGuards(): void {
  const cookie: SessionCookie = Session.wrap("cookie", "sid=1")
  const presented: PresentedSession = Session.wrap("presented", { cookie })
  const me: ReceivedPortalMe = PortalMe.wrap("received", {
    orgId: "org_1",
    email: "user@example.test",
  })
  const rawHttp: OpaqueHttpRaw<string> = wrapOpaqueHttpRaw("raw-http")

  // 1. Non-owning caller cannot construct a minted ObjValue
  // @ts-expect-error cannot wrap minted state "ctx"
  void (() => Session.wrap("ctx", { orgId: "org_1", actorId: "usr_1" }))

  const acceptCtx = (ctx: ProductCtx): string => ctx.orgId
  // @ts-expect-error raw unbranded object cannot satisfy minted ProductCtx
  void (() => acceptCtx({ orgId: "org_1", actorId: "usr_1" }))
  // @ts-expect-error entry state PresentedSession cannot satisfy minted ProductCtx
  void (() => acceptCtx(presented))
  // @ts-expect-error entry state cookie cannot satisfy entry state presented
  const wrongEntry: PresentedSession = cookie
  // @ts-expect-error schema-backed entry state rejects wrong payload shape
  void (() => PortalMe.wrap("received", { orgId: 123, email: "bad" }))
  void wrongEntry

  // 2. Entry state cannot satisfy a minted-requiring defineDoor or defineClient
  const ordersDoor = defineDoor({
    door: "srn:door:acme-orders/submit",
    exposure: "binding",
    via: "binding",
    accepts: [Session.srn("ctx")],
    returns: [OrderReceipt.srn("issued")],
    envelope: ProductReplyEnv.id,
    calls: {
      submit: (ctx: ProductCtx): ProductWire<OrderReceiptIssued> =>
        ProductReplyEnv.brand({ ok: true, value: { orderId: ctx.orgId } as OrderReceiptIssued }),
    },
  })
  // @ts-expect-error entry state PresentedSession cannot call minted-requiring defineDoor
  void (() => ordersDoor.calls.submit(presented))
  // @ts-expect-error opaque http/raw entry cannot call minted-requiring defineDoor
  void (() => ordersDoor.calls.submit(rawHttp))

  void (() =>
    defineDoor({
      door: "srn:door:acme-orders/bad-door",
      accepts: [Session.srn("ctx")],
      // @ts-expect-error entry state PresentedSession is not in accepts: [session#ctx@1]
      calls: {
        submit: (bad: PresentedSession): string => bad.cookie,
      },
    }))

  const proxyDoor = defineDoor({
    door: "srn:door:acme-proxy/ingress",
    exposure: "public",
    via: "https",
    accepts: [OPAQUE_HTTP_RAW_SRN],
    returns: [OPAQUE_HTTP_RAW_SRN],
    calls: {
      forward: (req: OpaqueHttpRaw<string>): OpaqueHttpRaw<string> => req,
    },
  })
  void proxyDoor.calls.forward(rawHttp)

  const ordersClient = defineClient({
    from: "srn:door:acme-gateway/bff",
    to: "srn:door:acme-orders/submit",
    in: [Session.srn("ctx")],
    out: [OrderReceipt.srn("issued")],
    envelope: ProductReplyEnv.id,
    calls: {
      submit: (ctx: ProductCtx): ProductWire<OrderReceiptIssued> => ordersDoor.calls.submit(ctx),
    },
  })
  // @ts-expect-error entry state PresentedSession cannot call minted-requiring defineClient
  void (() => ordersClient.calls.submit(presented))

  void (() =>
    defineClient({
      to: "srn:door:acme-orders/submit",
      in: [Session.srn("ctx")],
      // @ts-expect-error entry state PresentedSession is not in in: [session#ctx@1]
      calls: {
        submit: (bad: PresentedSession): string => bad.cookie,
      },
    }))

  // 3. Mixing mismatched wire envelopes fails
  const acceptPortal = (res: PortalWire<ReceivedPortalMe>): boolean => res.ok
  // @ts-expect-error unbranded object cannot satisfy PortalWire
  void (() => acceptPortal({ ok: true, value: me }))
  // @ts-expect-error ProductWire cannot satisfy PortalWire
  void (() => acceptPortal(ProductReplyEnv.brand({ ok: true, value: me })))

  void (() =>
    defineDoor({
      door: "srn:door:acme-orders/bad-env",
      accepts: [Session.srn("ctx")],
      envelope: ProductReplyEnv.id,
      // @ts-expect-error return envelope PortalWire disagrees with declared ProductReplyEnv
      calls: {
        submit: (_ctx: ProductCtx): PortalWire<ReceivedPortalMe> =>
          PortalResultEnv.brand({ ok: true, value: me }),
      },
    }))

  void (() =>
    defineClient({
      to: "srn:door:acme-orders/submit",
      // @ts-expect-error mixing two distinct srn:wire: envelopes on one defineClient
      calls: {
        a: (): PortalWire<ReceivedPortalMe> => PortalResultEnv.brand({ ok: true, value: me }),
        b: (): ProductWire<ReceivedPortalMe> => ProductReplyEnv.brand({ ok: true, value: me }),
      },
    }))

  // 4. Legacy srn:env: scheme and unprobed external anchor are rejected at compile time
  void (() =>
    defineEnvelope({
      // @ts-expect-error wire envelopes must use srn:wire:, never srn:env:
      id: "srn:env:acme/legacy@1",
    }))

  // @ts-expect-error external srn:res: anchor requires probe
  const missingProbe: ExternalAnchor = { srn: "srn:res:idp/jwks/main" }
  void missingProbe
}
