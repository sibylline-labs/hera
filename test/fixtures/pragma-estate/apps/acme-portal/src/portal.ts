// A curried client whose boundary types are descriptor aliases with no `@pragma:obj` or `@pragma:wire` tag.
import type * as Effect from "effect/Effect"
import {
  type BffFetcher,
  type BffResult,
  bffClient,
  defineEnvelope,
  defineObject,
  type EnvelopeOf,
  type StateOf,
} from "../../../../../../src/server/v1/index"

const Session = defineObject({ id: "srn:obj:acme/session@1", states: { cookie: { kind: "entry" } } })
const Me = defineObject({
  id: "srn:obj:acme/portal-me@1",
  states: { received: { kind: "minted", owner: "acme-accounts", terminal: true } },
})
const PortalEnv = defineEnvelope({ id: "srn:wire:acme/portal-result@1" })

type Cookie = StateOf<typeof Session, "cookie", string>
type Received = StateOf<typeof Me, "received", { readonly orgId: string }>
type Result<T> = EnvelopeOf<typeof PortalEnv, BffResult<T>>

export function createPortal(getBinding: () => BffFetcher | undefined) {
  return bffClient<typeof PortalEnv>()({
    from: "srn:door:acme-portal/app",
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (cookie: Cookie): Effect.Effect<Result<Received>> => send<Received>({ method: "GET", path: "/v1/portal/me", cookie }),
    }),
  })
}
