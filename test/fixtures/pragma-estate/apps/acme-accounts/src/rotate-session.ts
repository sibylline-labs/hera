// States named through the descriptor, never written out as SRN literals.
import * as Effect from "effect/Effect"
import { defineObject, defineTransition, type StateOf, verifier } from "../../../../../../src/server/v1/index"

const Session = defineObject({
  id: "srn:obj:acme/session@1",
  states: { presented: { kind: "entry" }, ctx: { kind: "minted", owner: "acme-accounts" } },
})

type Presented = StateOf<typeof Session, "presented", { readonly cookie: string }>

const rotate = defineTransition({
  name: "Accounts.rotateSession",
  from: [Session.srn("presented")],
  to: Session.srn("ctx"),
  anchor: "srn:secret:acme/session-signing-key",
})

export const rotateSession = verifier(rotate, (input: Presented) => Effect.succeed({ cookie: input.cookie }))
