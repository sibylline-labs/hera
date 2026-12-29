import type { ValidateBoundaryCalls } from "./boundary-types.js"
import type { ResolveWireId, WireRef } from "./envelope.js"
import type { DoorSrn, ObjSrn, ResSrn, SvcSrn } from "./srn.js"
import type { DoorExposure, ImpactFloor, TrustAnchorExpr, ViaChannel } from "./types.js"

/** Environment scope for a transition (e.g. `"prod"`, `["prod", "staging"]`). */
export type TransitionEnvScope = string | ReadonlyArray<string>

/** Explicit rationale for an intentionally unauthenticated/open door or client edge. */
export interface OpenReason {
  readonly because: string
}

/**
 * Specification for a minting transition (`defineTransition` / `verifier`).
 * Keep values literal so Pragma reads the transition and its anchor formula statically.
 */
export interface TransitionSpec<
  Name extends string = string,
  From extends ReadonlyArray<ObjSrn> = ReadonlyArray<ObjSrn>,
  To extends ObjSrn = ObjSrn,
> {
  readonly name: Name
  readonly from: From
  readonly to: To
  readonly anchor: TrustAnchorExpr
  readonly env?: TransitionEnvScope | undefined
}

/** Transition descriptor returned by `defineTransition`. */
export type TransitionDescriptor<
  Name extends string = string,
  From extends ReadonlyArray<ObjSrn> = ReadonlyArray<ObjSrn>,
  To extends ObjSrn = ObjSrn,
> = TransitionSpec<Name, From, To>

/**
 * Zero-overhead identity helper `(d) => d` declaring an anchored object-state transition.
 * Preserves exact literal types for compile-time verification and static AST extraction.
 */
export function defineTransition<const T extends TransitionSpec>(spec: T): T {
  return spec
}

/**
 * Inline minting transition declared directly on a verifier door (e.g. a webhook door
 * verifying an HMAC signature or a WebSocket handshake minting a lease right at entry).
 */
export interface DoorMintsSpec<
  From extends ReadonlyArray<ObjSrn> = ReadonlyArray<ObjSrn>,
  To extends ObjSrn = ObjSrn,
> {
  readonly from: From
  readonly to: To
  readonly anchor: TrustAnchorExpr
  readonly env?: TransitionEnvScope | undefined
}

/** Boundary method map attached to a `defineDoor` or `defineClient` descriptor. */
export type BoundaryCallsMap = Readonly<Record<string, (...args: ReadonlyArray<any>) => any>>

/**
 * Unified Pragma 1.0 inbound boundary descriptor (`defineDoor`).
 * Covers HTTP/public doors, webhooks, service bindings, WebSockets (`via: "ws"`), cron/alarm
 * triggers (`exposure: "cron"`, `via: "cron"`), opaque HTTP passthroughs (`srn:obj:http/raw@1`),
 * and queue consumers (`exposure: "queue"`, `via: "queue:pull"`).
 */
export interface DoorSpec<
  Accepts extends ReadonlyArray<ObjSrn> = ReadonlyArray<ObjSrn>,
  Env extends WireRef | undefined = WireRef | undefined,
  Calls extends BoundaryCallsMap | undefined = BoundaryCallsMap | undefined,
> {
  /** Door identifier or full `srn:door:<service>/<door>`. */
  readonly door: DoorSrn | (string & {})
  readonly exposure?: DoorExposure | undefined
  readonly via?: ViaChannel | undefined
  /** Upstream queue, cron/alarm resource, or service for `queue` / `cron` / `binding` doors. */
  readonly from?: ResSrn | SvcSrn | DoorSrn | undefined
  /** Object states accepted at this door. */
  readonly accepts: Accepts
  /** Object states returned by this door (HTTP / RPC / WebSocket). */
  readonly returns?: ReadonlyArray<ObjSrn> | undefined
  /** Wire envelope URI (`srn:wire:...`) or `defineEnvelope` descriptor. */
  readonly envelope?: Env
  /** Named guards/flags/policies enforced at this door. */
  readonly guards?: ReadonlyArray<string> | undefined
  /** Explicit open/unauthenticated rationale (e.g. health or sign-in start). */
  readonly open?: OpenReason | undefined
  /** Minimum user-impact class governed behind this door. */
  readonly impact_floor?: ImpactFloor | undefined
  /** Inline anchored minting transition(s) performed at this door. */
  readonly mints?: DoorMintsSpec | ReadonlyArray<DoorMintsSpec> | undefined
  /** Dead-letter queue for `exposure: "queue"` consumer doors. */
  readonly dead_letter_queue?: ResSrn | (string & {}) | undefined
  /** Optional encapsulated typed handler/method surface checked against `accepts` and `envelope`. */
  readonly calls?: Calls
}

type AllowedObjUnion<List> = List extends readonly [ObjSrn, ...ReadonlyArray<ObjSrn>]
  ? List[number]
  : never

type ValidateDoorSpec<D extends DoorSpec> =
  D extends { readonly calls: infer Calls extends BoundaryCallsMap }
    ? {
        readonly calls: ValidateBoundaryCalls<
          ResolveWireId<D["envelope"]>,
          AllowedObjUnion<D["accepts"]>,
          Calls
        >
      }
    : unknown

/**
 * Zero-overhead identity helper `(d) => d` declaring any inbound door (public HTTP, webhook,
 * service binding, WebSocket, queue consumer, or cron/alarm). Performs zero runtime work so
 * browser and Worker bundles pay zero overhead while enforcing boundary types at compile time.
 */
export function defineDoor<const D extends DoorSpec>(spec: D & ValidateDoorSpec<NoInfer<D>>): D {
  return spec
}

/**
 * Unified Pragma 1.0 outbound boundary descriptor (`defineClient`).
 * Covers sync BFF/HTTP/RPC bindings, WebSocket handshake/frame clients, and async queue producers.
 */
export interface ClientSpec<
  To extends DoorSrn | SvcSrn | ResSrn = DoorSrn | SvcSrn | ResSrn,
  Env extends WireRef | undefined = WireRef | undefined,
  In extends ReadonlyArray<ObjSrn> | undefined = ReadonlyArray<ObjSrn> | undefined,
  Out extends ReadonlyArray<ObjSrn> | undefined = ReadonlyArray<ObjSrn> | undefined,
  Calls extends BoundaryCallsMap | undefined = BoundaryCallsMap | undefined,
> {
  /** Originating door or service (optional; defaults to owning service). */
  readonly from?: DoorSrn | SvcSrn | undefined
  /** Target door, service, or resource URI. */
  readonly to: To
  /** Transport channel (optional when derived from infra config). */
  readonly via?: ViaChannel | undefined
  /** Uniform wire envelope URI (`srn:wire:...`) or descriptor (optional when derived from `calls`). */
  readonly envelope?: Env
  /** Guards/policies required before crossing this client boundary. */
  readonly guards?: ReadonlyArray<string> | undefined
  /** Explicit open/unauthenticated rationale. */
  readonly open?: OpenReason | undefined
  /** Optional cross-repo git SHA or ref pin for contract drift checks. */
  readonly pin?: string | undefined
  /** Object states sent across this client boundary. */
  readonly in?: In
  /** Object states received from this client boundary. */
  readonly out?: Out
  /** Encapsulated typed method surface checked against `in` and `envelope`. */
  readonly calls?: Calls
}

type ValidateClientSpec<C extends ClientSpec> =
  C extends { readonly calls: infer Calls extends BoundaryCallsMap }
    ? {
        readonly calls: ValidateBoundaryCalls<
          ResolveWireId<C["envelope"]>,
          AllowedObjUnion<C["in"]>,
          Calls
        >
      }
    : unknown

/**
 * Zero-overhead identity helper `(d) => d` declaring an outbound client boundary.
 * Performs zero runtime work while enforcing state and envelope consistency at compile time.
 */
export function defineClient<const C extends ClientSpec>(
  spec: C & ValidateClientSpec<NoInfer<C>>
): C {
  return spec
}
