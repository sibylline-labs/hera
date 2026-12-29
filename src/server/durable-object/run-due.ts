import type * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import type { HeraSqlError } from "./types.js"

/**
 * Runs the due rows of one alarm pass, `concurrency` at a time, in order. A storage failure stops
 * further rows from starting; it is raised only once the rows already running have finished, so it
 * never interrupts one. Nothing starts once storage was purged.
 */
export function runDueRows<Row>(options: {
  readonly due: ReadonlyArray<Row>
  readonly concurrency: number
  readonly isInitialized: () => boolean
  readonly run: (row: Row) => Effect.Effect<void, HeraSqlError, never>
}): Effect.Effect<void, HeraSqlError, never> {
  return Effect.gen(function* () {
    let failure: Cause.Cause<HeraSqlError> | undefined
    yield* Effect.forEach(
      options.due,
      (row) =>
        Effect.gen(function* () {
          if (failure !== undefined || !options.isInitialized()) {
            return
          }
          const exit = yield* Effect.exit(options.run(row))
          if (exit._tag === "Failure") {
            failure ??= exit.cause
          }
        }),
      { concurrency: options.concurrency, discard: true }
    )
    if (failure !== undefined) {
      return yield* Effect.failCause(failure)
    }
  })
}
