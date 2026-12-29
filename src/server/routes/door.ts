/**
 * Door descriptors: who can reach a Worker's external door, how it checks its caller, who may
 * call it and what it hands requests to, stated once in code so the graph derives an
 * `srn:entrypoint:<service>/<door>` node with no pragma. The shape is the `@sibylline-labs/pragma`
 * door descriptor convention, which pragma reads statically by callee name, so Hera exports the
 * convention's name, `defineEntrypoint`. Call it with one object literal whose values are string
 * literals, arrays or nested object literals. A computed value is unreadable there, so keep these
 * literal.
 */

/** Who can reach the door. Omit it on a Worker whose `cloudflare.config.ts` derives it. */
export type HeraDoorExposure = "public" | "webhook" | "binding"

/** How the door checks its caller. */
export type HeraDoorAuthKind =
  | "bearer"
  | "session-cookie"
  | "webhook-hmac"
  | "oauth-callback"
  | "delegated"
  | "none"

/** Who may call the door. */
export type HeraDoorPrincipal = "anonymous" | "user" | "admin" | "service" | "vendor" | "operator"

/** The lowest user-impact class a change behind the door can carry. */
export type HeraDoorImpactFloor = "U0" | "U1" | "U2" | "U3"

/** One caller check: its kind, the gate SRN it enforces, or the service that verifies for it. */
export interface HeraDoorAuth {
  readonly kind: HeraDoorAuthKind
  /** The SRN of the gate this check enforces. */
  readonly gate?: string
  /** The service that verifies the caller before the request reaches this door. */
  readonly verified_by?: string
  readonly because?: string
}

/** A door descriptor, for `Hera.router` / `Hera.prefixRouter` `door` or a module-level const. */
export interface HeraDoor {
  /** The door's name, `srn:entrypoint:<service>/<door>`; `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/`. */
  readonly door: string
  readonly exposure?: HeraDoorExposure
  readonly auth: ReadonlyArray<HeraDoorAuth>
  readonly principals: ReadonlyArray<HeraDoorPrincipal>
  readonly impact_floor?: HeraDoorImpactFloor
  /** Services or SRNs the door hands requests to. */
  readonly calls?: ReadonlyArray<string>
}

/** Declares a door. Values keep their literal types; the result and its arrays are frozen. */
export function defineEntrypoint<const D extends HeraDoor>(door: D): D {
  return Object.freeze({
    ...door,
    auth: Object.freeze(door.auth.map((auth) => Object.freeze({ ...auth }))),
    principals: Object.freeze([...door.principals]),
    ...(door.calls === undefined ? {} : { calls: Object.freeze([...door.calls]) }),
  }) as D
}
