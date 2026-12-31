import type { OrgId } from "../schema/index.js"

/**
 * Proof that a verifier or an authenticated route established the org of this run.
 *
 * The org sits in a private field, so an `OrgId`, an object literal, a spread of a real one, a cast
 * or a structured clone is not one: it does not cross RPC or a queue, and each Worker verifies its
 * own caller.
 */
class VerifiedOrg {
  readonly #orgId: OrgId | undefined

  static {
    // Otherwise `held.constructor` would hand any holder the way to build another.
    Reflect.deleteProperty(this.prototype, "constructor")
  }

  constructor(orgId: OrgId | undefined) {
    this.#orgId = orgId
    Object.freeze(this)
  }

  static orgIdOf(value: unknown): OrgId | undefined {
    return typeof value === "object" && value !== null && #orgId in value ? value.#orgId : undefined
  }
}

export type HeraVerifiedOrg = VerifiedOrg

/**
 * Builds the proof after a verification. Boundary-internal: no barrel or package subpath exports
 * it. `undefined` builds one that proves no org, which `verifiedOrgId` answers as `undefined`.
 */
export function grantVerifiedOrg(orgId: OrgId | undefined): HeraVerifiedOrg {
  return new VerifiedOrg(orgId)
}

/** The org `value` proves, or `undefined` when it is not a `HeraVerifiedOrg` or proves none. */
export function verifiedOrgId(value: unknown): OrgId | undefined {
  return VerifiedOrg.orgIdOf(value)
}
