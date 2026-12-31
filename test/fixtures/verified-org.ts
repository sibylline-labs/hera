import * as Effect from "effect/Effect"
import { Hera, type HeraVerifiedOrg, type OrgId } from "../../src/index.js"
import { verifier } from "../../src/server/v1/index.js"

/** A verifier that accepts what it is given: for tests about what happens after an org is verified. */
const trusting = Hera.verifiedOrg(
  verifier(
    {
      name: "Test.trustOrg",
      from: ["srn:obj:acme-orders/caller#presented"],
      to: "srn:obj:acme-orders/caller#verified",
      anchor: "srn:secret:acme-orders/caller-key",
    },
    (orgId: OrgId) => Effect.succeed({ orgId })
  )
)

export const proveOrg = (orgId: OrgId): HeraVerifiedOrg => Effect.runSync(trusting(orgId))
