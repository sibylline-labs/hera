import { type WireSrn, isWireSrnV1 } from "./srn.js"
import type { EnvelopeRefusal, EnvelopeValue } from "./types.js"

/** Specification passed to `defineEnvelope`. Uses the `srn:wire:` envelope scheme. */
export interface EnvelopeSpec<
  Id extends WireSrn = WireSrn,
  Refusals extends ReadonlyArray<EnvelopeRefusal> | undefined =
    | ReadonlyArray<EnvelopeRefusal>
    | undefined,
> {
  readonly id: Id
  /** Closed union of standing/retryable refusal codes carried by this wire envelope. */
  readonly refusals?: Refusals
}

/** Frozen wire-envelope descriptor returned by `defineEnvelope`. */
export interface EnvelopeDescriptor<
  Id extends WireSrn = WireSrn,
  Refusals extends ReadonlyArray<EnvelopeRefusal> | undefined =
    | ReadonlyArray<EnvelopeRefusal>
    | undefined,
> {
  readonly id: Id
  readonly refusals?: Refusals
  /** Brands a value into this wire envelope's phantom type with zero runtime overhead. */
  readonly brand: <T>(value: T) => EnvelopeValue<Id, T>
}

/** Type-level helper extracting `EnvelopeValue<Env["id"], T>` from a `defineEnvelope` descriptor. */
export type EnvelopeOf<Env extends EnvelopeDescriptor<any, any>, T> = EnvelopeValue<Env["id"], T>

/** Wire envelope reference accepted at type or value level: either a `WireSrn` or descriptor. */
export type WireRef = WireSrn | EnvelopeDescriptor<any, any>

/** Resolves a `WireRef` (`WireSrn`, `EnvelopeDescriptor`, or `undefined`) to its `WireSrn`. */
export type ResolveWireId<E> =
  [E] extends [undefined]
    ? undefined
    : E extends WireSrn
      ? E
      : E extends EnvelopeDescriptor<infer Id extends WireSrn, any>
        ? Id
        : never

/** Extracts the `WireSrn` string at runtime from a `WireRef`. */
export function resolveWireSrn(ref: WireRef): WireSrn {
  return typeof ref === "string" ? ref : ref.id
}

/**
 * Declares a Pragma 1.0 wire envelope (`srn:wire:<owner>/<name>[@<ver>]`) and optional refusal
 * catalog. Zero runtime `effect` dependency.
 */
export function defineEnvelope<
  const Id extends WireSrn,
  const Refusals extends ReadonlyArray<EnvelopeRefusal> | undefined = undefined,
>(spec: EnvelopeSpec<Id, Refusals>): EnvelopeDescriptor<Id, Refusals> {
  if (!isWireSrnV1(spec.id)) {
    throw new TypeError(
      `defineEnvelope: id "${spec.id}" must be srn:wire:<owner>/<name>[@<ver>]`
    )
  }
  const frozenRefusals =
    spec.refusals === undefined
      ? undefined
      : Object.freeze(
          spec.refusals.map((r) => {
            if (typeof r.code !== "string" || r.code.trim().length === 0) {
              throw new TypeError(`defineEnvelope("${spec.id}"): refusal code must be non-empty`)
            }
            return Object.freeze({ ...r })
          })
        )
  return Object.freeze({
    id: spec.id,
    ...(frozenRefusals === undefined ? {} : { refusals: frozenRefusals }),
    brand: <T>(value: T): EnvelopeValue<Id, T> => value as EnvelopeValue<Id, T>,
  }) as EnvelopeDescriptor<Id, Refusals>
}
