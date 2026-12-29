import type * as Effect from "effect/Effect"
import type { ObjSrn, WireSrn } from "./srn.js"
import type { EnvelopeIdOf, ObjSrnOf } from "./types.js"

declare const BoundaryErrorBrand: unique symbol

/** Branded compile-time diagnostic surfaced when a boundary declaration mixes states or envelopes. */
export interface BoundaryTypeError<Message extends string> {
  readonly [BoundaryErrorBrand]: Message
}

/** True iff `T` is a union of two or more distinct members. */
export type IsUnion<T, U = T> = [T] extends [never]
  ? false
  : T extends unknown
    ? [U] extends [T]
      ? false
      : true
    : never

/** Extracts the `srn:wire:` envelope ID returned by one boundary method (sync, Promise, or Effect). */
export type ExtractMethodEnvelope<Fn> =
  Fn extends (...args: ReadonlyArray<any>) => Effect.Effect<infer A, any, any>
    ? EnvelopeIdOf<A>
    : Fn extends (...args: ReadonlyArray<any>) => Promise<infer A>
      ? EnvelopeIdOf<A>
      : Fn extends (...args: ReadonlyArray<any>) => infer A
        ? EnvelopeIdOf<A>
        : never

/** Union of all distinct `srn:wire:` envelope IDs returned across a boundary method map. */
export type MethodsEnvelopeIds<M> = M extends Readonly<Record<string, (...args: ReadonlyArray<any>) => any>>
  ? { [K in keyof M]: ExtractMethodEnvelope<M[K]> }[keyof M]
  : never

type TupleObjSrns<Args extends ReadonlyArray<unknown>> = Args extends readonly [
  infer Head,
  ...infer Tail,
]
  ? ObjSrnOf<Head> | TupleObjSrns<Tail>
  : never

/** Union of all branded `ObjValue` state SRNs appearing in the parameter list of one method. */
export type MethodParamObjSrns<Fn> = Fn extends (...args: infer Args) => any
  ? TupleObjSrns<Args>
  : never

/** Union of all branded `ObjValue` state SRNs accepted across a boundary method map. */
export type MethodsParamObjSrns<M> = M extends Readonly<Record<string, (...args: ReadonlyArray<any>) => any>>
  ? { [K in keyof M]: MethodParamObjSrns<M[K]> }[keyof M]
  : never

/**
 * Compile-time validator for a `calls` method map on `defineDoor`, `defineClient`, or `bffClient`:
 *  1. Rejects mixing two or more distinct `srn:wire:` envelopes within the same boundary.
 *  2. Rejects any method returning a `srn:wire:` envelope that disagrees with the declared envelope.
 *  3. When `AllowedIn` is a non-empty `ObjSrn` union, rejects any method parameter carrying a
 *     branded `ObjValue` whose state SRN is not in `AllowedIn` (e.g. an `entry` state passed to a
 *     `minted`-requiring boundary).
 */
export type ValidateBoundaryCalls<
  DeclaredEnv extends WireSrn | undefined,
  AllowedIn extends ObjSrn | never,
  Calls,
> = [Calls] extends [undefined]
  ? unknown
  : IsUnion<MethodsEnvelopeIds<Calls>> extends true
    ? BoundaryTypeError<"Boundary calls must use one uniform srn:wire: envelope">
    : [DeclaredEnv] extends [WireSrn]
      ? [Exclude<MethodsEnvelopeIds<Calls>, DeclaredEnv>] extends [never]
        ? ValidateBoundaryParamStates<AllowedIn, Calls>
        : BoundaryTypeError<"Boundary call return envelope does not match declared envelope">
      : ValidateBoundaryParamStates<AllowedIn, Calls>

type ValidateBoundaryParamStates<AllowedIn extends ObjSrn | never, Calls> =
  [AllowedIn] extends [never]
    ? unknown
    : [Exclude<MethodsParamObjSrns<Calls>, AllowedIn>] extends [never]
      ? unknown
      : BoundaryTypeError<"Boundary call accepts an ObjValue state not declared in accepts/in">
