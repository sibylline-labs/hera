import {
  type OPAQUE_HTTP_RAW_SRN,
  type ObjSrn,
  type ObjStateSrn,
  type ResSrn,
  type SecretSrn,
  type WireSrn,
  isSrnKindV1,
  isValidEnvSlug,
} from "./srn.js"

/**
 * Closed transport vocabulary (owned by `@sibylline-labs/pragma`; mirrored here).
 */
export const V1_KNOWN_VIAS = [
  "binding",
  "https",
  "queue:push",
  "queue:pull",
  "ws",
  "cron",
] as const

/** Transport channel for a client edge or inbound door. */
export type ViaChannel = (typeof V1_KNOWN_VIAS)[number]

/** Closed door exposure vocabulary (owned by `@sibylline-labs/pragma`; mirrored here). */
export const V1_DOOR_EXPOSURES = ["public", "webhook", "binding", "queue", "cron"] as const

/** Who/what reaches a door at the service boundary. */
export type DoorExposure = (typeof V1_DOOR_EXPOSURES)[number]

/** Closed user-impact floor vocabulary (owned by `@sibylline-labs/pragma`; mirrored here). */
export const V1_IMPACT_FLOORS = ["U0", "U1", "U2", "U3"] as const

/** Minimum user-impact class governed behind a door. */
export type ImpactFloor = (typeof V1_IMPACT_FLOORS)[number]

/** Secret trust anchor: shorthand `srn:secret:...` string or explicit leaf with optional `env`. */
export type SecretAnchor =
  | SecretSrn
  | {
      readonly srn: SecretSrn
      readonly env?: string | undefined
    }

/**
 * External resource trust anchor. `probe` is mandatory so external `srn:res:` anchors can never
 * slip past Pragma's `anchor-unprobed` check.
 */
export type ExternalAnchor = {
  readonly srn: ResSrn
  readonly probe: string
  readonly env?: string | undefined
  readonly observed?: boolean | undefined
}

/** Leaf of a boolean trust-anchor formula: an internal secret or a probed external resource. */
export type AnchorLeaf = SecretAnchor | ExternalAnchor

/**
 * Boolean trust-anchor formula over flat URIs. Zero custody metadata flags: independence and
 * multi-party custody are judged directly from the estate graph's secret/resource ownership.
 */
export type TrustAnchorExpr =
  | AnchorLeaf
  | { readonly allOf: readonly TrustAnchorExpr[] }
  | { readonly anyOf: readonly TrustAnchorExpr[] }

/** One typed refusal variant declared once on a wire envelope (`srn:wire:`) node. */
export interface EnvelopeRefusal {
  readonly code: string
  readonly retryable?: boolean | undefined
}

/**
 * Validates and deeply freezes a `TrustAnchorExpr`. Used by server runtime wrappers (`verifier`,
 * `doorRouter`, `queueDoor`); pure descriptor helpers do not invoke this at runtime.
 */
export function freezeTrustAnchor<const A extends TrustAnchorExpr>(anchor: A): A {
  const expr: TrustAnchorExpr = anchor
  if (typeof expr === "string") {
    if (!isSrnKindV1(expr, "secret")) {
      throw new TypeError(`Invalid secret trust anchor "${expr}"`)
    }
    return expr as A
  }
  if ("allOf" in expr) {
    if (expr.allOf.length === 0) {
      throw new TypeError("TrustAnchorExpr.allOf must contain at least one anchor")
    }
    return Object.freeze({
      allOf: Object.freeze(expr.allOf.map((item) => freezeTrustAnchor(item))),
    }) as unknown as A
  }
  if ("anyOf" in expr) {
    if (expr.anyOf.length === 0) {
      throw new TypeError("TrustAnchorExpr.anyOf must contain at least one anchor")
    }
    return Object.freeze({
      anyOf: Object.freeze(expr.anyOf.map((item) => freezeTrustAnchor(item))),
    }) as unknown as A
  }
  if (expr.env !== undefined && !isValidEnvSlug(expr.env)) {
    throw new TypeError(`Invalid trust anchor env slug "${expr.env}"`)
  }
  if (isSrnKindV1(expr.srn, "secret")) {
    return Object.freeze({ ...expr }) as unknown as A
  }
  if (!isSrnKindV1(expr.srn, "res")) {
    throw new TypeError(`Invalid external trust anchor srn "${expr.srn}"`)
  }
  const external = expr as ExternalAnchor
  if (typeof external.probe !== "string" || external.probe.trim().length === 0) {
    throw new TypeError(`External trust anchor "${external.srn}" requires a non-empty probe`)
  }
  return Object.freeze({ ...external }) as unknown as A
}

// Phantom brand symbols: never instantiated at runtime and never exported, so external code
// cannot forge a minted `ObjValue` or branded `EnvelopeValue`.
declare const ObjIdBrand: unique symbol
declare const ObjStateBrand: unique symbol
declare const WireIdBrand: unique symbol
declare const VerifiedBrand: unique symbol
declare const CustodyBrand: unique symbol

/** Zero-runtime-overhead phantom brand carrying an object family URI and state on `Payload`. */
export type ObjValue<
  Id extends ObjSrn,
  State extends string,
  Payload,
> = Payload & {
  readonly [ObjIdBrand]: Id
  readonly [ObjStateBrand]: State
}

/** Marks a value a `verifier` answered. `obj.wrap` never adds it, so an entry state is never `Minted`. */
export interface Verified {
  readonly [VerifiedBrand]: true
}

/**
 * `Obj` in the minted state `State`, for example `Minted<SpendHold, "reserved">`. The only source is
 * a `verifier` whose `to` ends in `#<State>`: its result is assignable here with no cast, and
 * `@sibylline-labs/pragma` refuses `as Minted<...>`.
 */
export type Minted<Obj, State extends string> = Obj &
  Verified & {
    readonly [ObjStateBrand]: State
  }

/** Closed custody vocabulary (owned by `@sibylline-labs/pragma`; mirrored here). */
export type CustodyTag = "pci" | "secret" | "cookie" | "pii"

/**
 * An opaque value under custody. It is not assignable to `string` or to any payload type, so it
 * cannot reach a typed sink; only the vault that owns the tag may cast it back. A sink typed
 * `unknown` or `any` still accepts it.
 */
export interface CustodyTagged<Tag extends CustodyTag = CustodyTag> {
  readonly [CustodyBrand]: Tag
}

/** Zero-runtime-overhead phantom brand carrying a wire-envelope URI (`srn:wire:`) on `T`. */
export type EnvelopeValue<Id extends WireSrn, T> = T & {
  readonly [WireIdBrand]: Id
}

/** Branded opaque HTTP passthrough payload carrying `srn:obj:http/raw@1` (`entry` trust level). */
export type OpaqueHttpRaw<Payload = unknown> = ObjValue<typeof OPAQUE_HTTP_RAW_SRN, "", Payload>

/** Zero-overhead identity helper branding an opaque HTTP proxy value as `srn:obj:http/raw@1`. */
export function wrapOpaqueHttpRaw<P>(value: P): OpaqueHttpRaw<P> {
  return value as OpaqueHttpRaw<P>
}

/** Extracts the base object URI from an `ObjValue`, or `never` for unbranded types. */
export type ObjIdOf<V> = V extends { readonly [ObjIdBrand]: infer Id extends ObjSrn }
  ? Id
  : never

/** Extracts the state name from an `ObjValue`, or `never` for unbranded types. */
export type ObjStateOf<V> = V extends { readonly [ObjStateBrand]: infer S extends string }
  ? S
  : never

/** Extracts the full state SRN (`srn:obj:<owner>/<name>[#<state>][@<ver>]`) from an `ObjValue`. */
export type ObjSrnOf<V> = V extends {
  readonly [ObjIdBrand]: infer Id extends ObjSrn
  readonly [ObjStateBrand]: infer S extends string
}
  ? ObjStateSrn<Id, S>
  : never

/** Extracts the wire-envelope URI (`srn:wire:...`) from an `EnvelopeValue`, or `never`. */
export type EnvelopeIdOf<V> = V extends { readonly [WireIdBrand]: infer Id extends WireSrn }
  ? Id
  : never

/**
 * Converts an `ObjSrn` (`srn:obj:<owner>/<name>[#<state>][@<ver>]`) and `Payload` into the exact
 * `ObjValue<BaseId, State, Payload>` brand produced by `defineObject` or `wrapOpaqueHttpRaw`.
 */
export type ObjValueForSrn<S extends ObjSrn, Payload> =
  S extends `srn:obj:${infer Owner}/${infer Name}#${infer State}@${infer Ver}`
    ? ObjValue<`srn:obj:${Owner}/${Name}@${Ver}`, State, Payload>
    : S extends `srn:obj:${infer Owner}/${infer Name}#${infer State}`
      ? ObjValue<`srn:obj:${Owner}/${Name}`, State, Payload>
      : ObjValue<S, "", Payload>

/** Wire envelope carried between `queueClient` and `queueDoor` over Cloudflare Queues. */
export interface QueueWireMessage<
  Obj extends ObjSrn = ObjSrn,
  Payload = unknown,
> {
  readonly obj: Obj
  readonly envelope?: WireSrn | undefined
  readonly payload: Payload
}

/** Checks whether a raw queue message body is a `QueueWireMessage` emitted by `queueClient`. */
export function isQueueWireMessage(value: unknown): value is QueueWireMessage {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    typeof record.obj === "string" &&
    isSrnKindV1(record.obj, "obj") &&
    "payload" in record &&
    (record.envelope === undefined ||
      (typeof record.envelope === "string" && isSrnKindV1(record.envelope, "wire")))
  )
}
