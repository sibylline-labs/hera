// Pragma 1.0 Worker consumer type-level guards: cast-free bffClient omitting runtime `envelope`,
// envelope mismatch rejection, and minted-only queueClient guards. Every `@ts-expect-error` below
// must fail to compile.
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
  bffClient,
  defineEnvelope,
  defineObject,
  queueClient,
  type BffFetcher,
  type BffResult,
  type EnvelopeOf,
  type QueueWireMessage,
  type StateOf,
} from "@sibylline-labs/hera/v1"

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

const PortalResultEnv = defineEnvelope({ id: "srn:wire:acme/portal-result@1" })
const ProductReplyEnv = defineEnvelope({ id: "srn:wire:acme/product-reply@1" })

type SessionCookie = StateOf<typeof Session, "cookie", string>
type PresentedSession = StateOf<typeof Session, "presented", { readonly cookie: SessionCookie }>
type ReceivedPortalMe = StateOf<typeof PortalMe, "received">
type PortalResult<T> = EnvelopeOf<typeof PortalResultEnv, BffResult<T>>
type ProductReply<T> = EnvelopeOf<typeof ProductReplyEnv, BffResult<T>>

export function assertWorkerV1CastFreeAndForgeryGuards(
  getBinding: () => BffFetcher | undefined
): void {
  const cookie: SessionCookie = Session.wrap("cookie", "sid=1")
  const presented: PresentedSession = Session.wrap("presented", { cookie })

  // Form A1: curried phantom with EnvelopeDescriptor — omits runtime `envelope`, zero casts.
  const curriedDesc = bffClient<typeof PortalResultEnv>()({
    from: "srn:door:acme-dash/app",
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (session: SessionCookie): Effect.Effect<PortalResult<ReceivedPortalMe>> =>
        send<ReceivedPortalMe>({ method: "GET", path: "/v1/portal/me", cookie: session }),
    }),
  })
  const curriedOut: Effect.Effect<PortalResult<ReceivedPortalMe>> = curriedDesc.me(cookie)
  const runtimeOmitted: undefined = curriedDesc.client.envelope

  // Form A2: curried phantom with literal WireSrn — omits runtime `envelope`, zero casts.
  const curriedSrn = bffClient<"srn:wire:acme/portal-result@1">()({
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (session: SessionCookie): Effect.Effect<PortalResult<ReceivedPortalMe>> =>
        send<ReceivedPortalMe>({ method: "GET", path: "/v1/portal/me", cookie: session }),
    }),
  })
  const curriedSrnOut: Effect.Effect<PortalResult<ReceivedPortalMe>> = curriedSrn.me(cookie)

  // Form A mismatch guard (caught on both `calls` and `send`).
  void (() =>
    bffClient<typeof PortalResultEnv>()({
      to: "srn:door:acme-gateway/dash-bff",
      getBinding,
      // @ts-expect-error return envelope ProductReply disagrees with locked PortalResultEnv
      calls: (send) => ({
        wrong: (): Effect.Effect<ProductReply<ReceivedPortalMe>> =>
          // @ts-expect-error send is locked to PortalResultEnv, cannot return ProductReply
          send<ReceivedPortalMe>({ method: "GET", path: "/v1/portal/me" }),
      }),
    }))

  // Form B: single-call omitting runtime `envelope` via per-call `send<T, Env>` — zero casts.
  const singleCall = bffClient({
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
  const singleOut: Effect.Effect<PortalResult<ReceivedPortalMe>> = singleCall.me(cookie)

  // Form B with Schema decoder and wire envelope — zero casts.
  const singleSchema = bffClient({
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (): Effect.Effect<PortalResult<{ readonly orgId: string; readonly email: string }>> =>
        send<typeof PortalMeSchema, typeof PortalResultEnv>(
          { method: "GET", path: "/v1/portal/me" },
          PortalMeSchema
        ),
    }),
  })
  const singleSchemaOut: Effect.Effect<
    PortalResult<{ readonly orgId: string; readonly email: string }>
  > = singleSchema.me()

  // Form B mismatch guard: mixing two different envelopes on one envelope-omitted bffClient.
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

  // Form C: runtime envelope accepts EnvelopeDescriptor cleanly without casts.
  const withRuntimeEnv = bffClient({
    to: "srn:door:acme-gateway/dash-bff",
    envelope: PortalResultEnv,
    getBinding,
    calls: (send) => ({
      me: (session: SessionCookie): Effect.Effect<PortalResult<ReceivedPortalMe>> =>
        send<ReceivedPortalMe>({ method: "GET", path: "/v1/portal/me", cookie: session }),
    }),
  })
  const withRuntimeOut: Effect.Effect<PortalResult<ReceivedPortalMe>> = withRuntimeEnv.me(cookie)

  // queueClient rejects undeclared state SRNs and entry-state smuggling into minted SRNs.
  const qClient = queueClient({
    to: "srn:res:cloudflare/queue/orders",
    via: "queue:push",
    in: [Session.srn("ctx")],
  })
  const qBinding = { send: async (_m: QueueWireMessage) => undefined }
  // @ts-expect-error entry state presented cannot be sent under minted session#ctx@1
  void (() => qClient.send(qBinding, Session.srn("ctx"), presented))
  // @ts-expect-error cookie state SRN is not declared in qClient.client.in
  void (() => qClient.send(qBinding, Session.srn("cookie"), cookie))

  void [curriedOut, runtimeOmitted, curriedSrnOut, singleOut, singleSchemaOut, withRuntimeOut]
}
