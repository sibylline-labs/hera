// Breaks the policy on purpose; test/effect-lint.test.ts expects each finding.
import * as Effect from "effect/Effect"
import type { Call } from "effect/testing/Spy"

export interface LeaksUnstable {
  readonly call: Call<readonly [string], number>
}

export const runsInside = Effect.gen(function* () {
  yield* Effect.void
  return Effect.runSync(Effect.succeed(1))
})
