import * as Effect from "effect/Effect"
import { grantVerifiedOrg, type HeraVerifiedOrg } from "../../core/authority/verified-org.js"
import { fn } from "../../core/fn/index.js"
import { OrgId } from "../../core/schema/index.js"
import type { TransitionSpec } from "../../core/v1/descriptors.js"
import type { Verified } from "../../core/v1/types.js"
import { TenantIdentityError } from "../durable-object/types.js"

/** A `verifier(...)` whose minted payload names the org it verified. */
export interface HeraOrgVerifier<Args extends ReadonlyArray<unknown>, E, R> {
  (...args: Args): Effect.Effect<Verified & { readonly orgId: OrgId }, E, R>
  readonly transition: TransitionSpec
}

/**
 * Turns a `verifier` into one that answers the `HeraVerifiedOrg` a `createWorker` `dispatch` takes.
 * Its minted payload must carry the `orgId` the verifier read from the credential it checked, never
 * one the caller sent beside it. A payload whose `orgId` is malformed is refused.
 */
export function verifiedOrg<Args extends ReadonlyArray<unknown>, E, R>(
  verify: HeraOrgVerifier<Args, E, R>
): (...args: Args) => Effect.Effect<HeraVerifiedOrg, E | TenantIdentityError, R> {
  return (...args) =>
    fn(`${verify.transition.name}.org`)(function* () {
      const { orgId } = yield* verify(...args)
      if (!OrgId.is(orgId)) {
        return yield* Effect.fail(new TenantIdentityError({ reason: "the verifier answered no valid OrgId" }))
      }
      return grantVerifiedOrg(orgId)
    })()
}
