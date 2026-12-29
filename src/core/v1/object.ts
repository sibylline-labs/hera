import type * as Schema from "effect/Schema"
import {
  type ConfigSrn,
  type ObjSrn,
  type ObjStateSrn,
  type ResSrn,
  type SvcSrn,
  formatObjStateSrn,
  parseObjSrn,
} from "./srn.js"
import type { ObjValue } from "./types.js"

/**
 * Unverified entry state of a Pragma object (e.g. raw cookie, webhook payload, presented token).
 * Entry states may be branded directly via `obj.wrap(state, value)`.
 */
export interface EntryStateSpec<S extends Schema.Top | undefined = undefined> {
  readonly kind: "entry"
  readonly schema?: S
}

/**
 * Verified/minted state of a Pragma object. Only a `verifier` transition carrying a trust anchor
 * may mint this state.
 *
 * - `independent: true`: no `anyOf` branch in the minting anchor formula may be satisfied solely
 *   by estate-`reads`-held secrets.
 * - `terminal: true`: marks an intentional sink state so coherence checks do not flag it orphaned.
 */
export interface MintedStateSpec<S extends Schema.Top | undefined = undefined> {
  readonly kind: "minted"
  readonly owner: SvcSrn | (string & {})
  readonly independent?: boolean | undefined
  readonly terminal?: boolean | undefined
  readonly schema?: S
}

export type ObjectStateSpec = EntryStateSpec<any> | MintedStateSpec<any>

/** Extracts the state names whose kind is `"entry"`. */
export type EntryStateName<States extends Readonly<Record<string, ObjectStateSpec>>> = {
  [K in keyof States & string]: States[K] extends { readonly kind: "entry" } ? K : never
}[keyof States & string]

/** Extracts the state names whose kind is `"minted"`. */
export type MintedStateName<States extends Readonly<Record<string, ObjectStateSpec>>> = {
  [K in keyof States & string]: States[K] extends { readonly kind: "minted" } ? K : never
}[keyof States & string]

type StateSchemaPayload<Spec extends ObjectStateSpec> =
  Spec extends { readonly schema: infer Sch extends Schema.Top } ? Sch["Type"] : unknown

/** Narrow-to-wide state order: either a chain `["admin", "member"]` or explicit pairs. */
export type ObjectStateOrder<StateName extends string> =
  | ReadonlyArray<StateName>
  | ReadonlyArray<readonly [StateName, StateName]>

/** Specification passed to `defineObject`. Keep values literal so Pragma reads them statically. */
export interface ObjectSpec<
  Id extends ObjSrn = ObjSrn,
  States extends Readonly<Record<string, ObjectStateSpec>> = Readonly<
    Record<string, ObjectStateSpec>
  >,
> {
  /** Base object URI: `srn:obj:<owner>/<name>[@<ver>]` (no `#state` fragment). */
  readonly id: Id
  /** Named states of this object (`entry` or `minted`). */
  readonly states: States
  /** Narrow-to-wide partial order for posture widening checks. */
  readonly order?: ObjectStateOrder<NoInfer<keyof States & string>> | undefined
  /** Presentation-only human labels per state. */
  readonly alias?: Readonly<Partial<Record<NoInfer<keyof States & string>, string>>> | undefined
  /** Shared deterministic derivation inputs (e.g. config or resource SRNs). */
  readonly derived_from?: ReadonlyArray<ConfigSrn | ResSrn> | undefined
}

/** Frozen object descriptor returned by `defineObject`. */
export interface ObjectDescriptor<
  Id extends ObjSrn = ObjSrn,
  States extends Readonly<Record<string, ObjectStateSpec>> = Readonly<
    Record<string, ObjectStateSpec>
  >,
> {
  readonly id: Id
  readonly states: States
  readonly order?: ObjectStateOrder<keyof States & string> | undefined
  readonly alias?: Readonly<Partial<Record<keyof States & string, string>>> | undefined
  readonly derived_from?: ReadonlyArray<ConfigSrn | ResSrn> | undefined
  /** Formats a declared state name into its typed state SRN `srn:obj:<owner>/<name>#<state>[@<ver>]`. */
  readonly srn: <const S extends keyof States & string>(state: S) => ObjStateSrn<Id, S>
  /**
   * Brands a value into an `entry` state of this object with zero runtime wrapper overhead.
   * Only `{ kind: "entry" }` states are permitted: minted states require a `verifier`.
   */
  readonly wrap: <
    const S extends EntryStateName<States>,
    P = StateSchemaPayload<States[S]>,
  >(
    state: S,
    value: States[S] extends { readonly schema: infer Sch extends Schema.Top }
      ? Sch["Type"]
      : P
  ) => ObjValue<
    Id,
    S,
    States[S] extends { readonly schema: infer Sch extends Schema.Top } ? Sch["Type"] : P
  >
}

/**
 * Type-level helper extracting the branded `ObjValue` for one state of a `defineObject` descriptor.
 */
export type StateOf<
  Obj extends ObjectDescriptor<any, any>,
  State extends keyof Obj["states"] & string,
  Payload = StateSchemaPayload<Obj["states"][State]>,
> = ObjValue<Obj["id"], State, Payload>

function validateOrderStates(
  id: string,
  order: ObjectStateOrder<string>,
  states: Readonly<Record<string, ObjectStateSpec>>
): ObjectStateOrder<string> {
  const frozenItems: Array<string | readonly [string, string]> = []
  for (const item of order) {
    if (typeof item === "string") {
      if (!Object.hasOwn(states, item)) {
        throw new TypeError(`defineObject("${id}"): order references unknown state "${item}"`)
      }
      frozenItems.push(item)
    } else {
      const [narrow, wide] = item
      if (!Object.hasOwn(states, narrow)) {
        throw new TypeError(`defineObject("${id}"): order references unknown state "${narrow}"`)
      }
      if (!Object.hasOwn(states, wide)) {
        throw new TypeError(`defineObject("${id}"): order references unknown state "${wide}"`)
      }
      frozenItems.push(Object.freeze([narrow, wide] as const))
    }
  }
  return Object.freeze(frozenItems) as ObjectStateOrder<string>
}

/**
 * Declares a Pragma 1.0 object family and its state machine (`entry` and `minted` states).
 * Zero runtime `effect` dependency; returns a frozen descriptor with `.srn` and entry-only `.wrap`.
 */
export function defineObject<
  const Id extends ObjSrn,
  const States extends Readonly<Record<string, ObjectStateSpec>>,
>(spec: ObjectSpec<Id, States>): ObjectDescriptor<Id, States> {
  const parsed = parseObjSrn(spec.id)
  if (parsed === undefined || parsed.state !== undefined) {
    throw new TypeError(
      `defineObject: id "${spec.id}" must be a base srn:obj:<owner>/<name>[@<ver>] with no #state`
    )
  }

  const stateNames = Object.keys(spec.states)
  if (stateNames.length === 0) {
    throw new TypeError(`defineObject("${spec.id}"): states must declare at least one state`)
  }

  const frozenStates: Record<string, ObjectStateSpec> = {}
  for (const [name, stateSpec] of Object.entries(spec.states)) {
    if (name.length === 0 || name.includes("#") || name.includes("@")) {
      throw new TypeError(`defineObject("${spec.id}"): invalid state name "${name}"`)
    }
    if (stateSpec.kind === "minted" && stateSpec.owner.trim().length === 0) {
      throw new TypeError(`defineObject("${spec.id}"): minted state "${name}" requires an owner`)
    }
    frozenStates[name] = Object.freeze({ ...stateSpec })
  }
  Object.freeze(frozenStates)

  const frozenOrder =
    spec.order === undefined ? undefined : validateOrderStates(spec.id, spec.order, frozenStates)

  if (spec.alias !== undefined) {
    for (const state of Object.keys(spec.alias)) {
      if (!Object.hasOwn(frozenStates, state)) {
        throw new TypeError(`defineObject("${spec.id}"): alias references unknown state "${state}"`)
      }
    }
  }

  const srn = <const S extends keyof States & string>(state: S): ObjStateSrn<Id, S> => {
    if (!Object.hasOwn(frozenStates, state)) {
      throw new TypeError(`defineObject("${spec.id}"): unknown state "${state}"`)
    }
    return formatObjStateSrn(spec.id, state)
  }

  const wrap = (<const S extends EntryStateName<States>, P = StateSchemaPayload<States[S]>>(
    state: S,
    value: unknown
  ) => {
    const stateSpec = frozenStates[state]
    if (stateSpec === undefined) {
      throw new TypeError(`defineObject("${spec.id}"): unknown state "${state}"`)
    }
    if (stateSpec.kind !== "entry") {
      throw new TypeError(
        `defineObject("${spec.id}"): cannot wrap minted state "${state}"; minted states require a verifier`
      )
    }
    return value as ObjValue<Id, S, P>
  }) as ObjectDescriptor<Id, States>["wrap"]

  return Object.freeze({
    id: spec.id,
    states: frozenStates as States,
    ...(frozenOrder === undefined ? {} : { order: frozenOrder }),
    ...(spec.alias === undefined ? {} : { alias: Object.freeze({ ...spec.alias }) }),
    ...(spec.derived_from === undefined
      ? {}
      : { derived_from: Object.freeze([...spec.derived_from]) }),
    srn,
    wrap,
  }) as ObjectDescriptor<Id, States>
}
