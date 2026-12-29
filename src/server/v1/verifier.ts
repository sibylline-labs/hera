import * as Effect from "effect/Effect"
import { type AnyHeraDefinedError, HeraError } from "../../core/errors/index.js"
import { fn } from "../../core/fn/index.js"
import type { TransitionSpec } from "../../core/v1/descriptors.js"
import type { ObjValueForSrn, Verified } from "../../core/v1/types.js"
import { extractSafeDefectName } from "../routes/response.js"
import { freezeTransitionSpec } from "./freeze.js"

/**
 * Callable Effectful verifier returned by `verifier(spec, impl)`.
 *
 * - Runs inside `Hera.fn(spec.name)` for automatic span + `HeraCtx` enrichment.
 * - Brands the returned payload as `ObjValueForSrn<Spec["to"], OutputPayload>` at the type level
 *   with zero runtime wrapper overhead, marked `Verified` so it is assignable to `Minted<...>`.
 * - Fails closed on synchronous throws and Effect defects (`503 internal_unavailable`, never
 *   leaking raw defect messages), while preserving typed `HeraError` refusals.
 * - Exposes the validated, frozen `spec` on `.transition` for introspection.
 */
export interface Verifier<
  Spec extends TransitionSpec,
  Args extends ReadonlyArray<unknown>,
  OutputPayload,
  E = HeraError,
  R = never,
> {
  (...args: Args): Effect.Effect<ObjValueForSrn<Spec["to"], OutputPayload> & Verified, E | HeraError, R>
  readonly transition: Spec
}

/**
 * Wraps an Effectful verification implementation with its anchored `TransitionSpec`.
 */
export function verifier<
  const Spec extends TransitionSpec,
  Args extends ReadonlyArray<unknown>,
  OutputPayload,
  E = HeraError | AnyHeraDefinedError,
  R = never,
>(
  spec: Spec,
  impl: (...args: Args) => Effect.Effect<OutputPayload, E, R>
): Verifier<Spec, Args, OutputPayload, E, R> {
  const transition = freezeTransitionSpec(spec)

  const run = fn(transition.name, (...args: Args) =>
    Effect.suspend(() => impl(...args)).pipe(
      Effect.map((payload) => payload as ObjValueForSrn<Spec["to"], OutputPayload> & Verified),
      Effect.catchDefect((defect) =>
        Effect.fail(
          new HeraError({
            code: "internal_unavailable",
            httpStatus: 503,
            publicMessage: "Verification failed closed",
            fields: {
              transition: transition.name,
              to: transition.to,
              defect: extractSafeDefectName(defect),
            },
            cause: defect,
          })
        )
      )
    )
  )

  return Object.assign(run, { transition }) as Verifier<Spec, Args, OutputPayload, E, R>
}
