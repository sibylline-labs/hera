/**
 * `HeraSqlCostDial`: `sqlCost.thresholds` read from a Logfire managed variable.
 *
 * Invariants:
 *  - `current` and `refresh` do no I/O: the read starts in a microtask, after the statement returns,
 *    and nothing on the statement path waits for it.
 *  - Unreadable keeps `HERA_SQL_COST_DEFAULTS`.
 *  - The dial is shared by every object of an isolate, so it holds no in-flight flag: a read begun by
 *    an object that was then evicted may never settle. Reads are throttled by time, and a sequence
 *    number drops an answer older than one already held.
 */

import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { dials, HERA_DIALS_DEFAULT_TTL_MS } from "../../../core/config/dials.js"
import type { HeraManagedVariables } from "../../../core/config/managed-variables.js"
import { HERA_SQL_COST_DEFAULTS, type HeraSqlCostThresholds } from "./sql-cost-thresholds.js"

/** The managed variable a dial reads unless it names another: `{ "rowsRead"?: n, "rowsWritten"?: n }`. */
export const HERA_SQL_COST_VARIABLE = "hera_sql_cost_thresholds"

const Bound = Schema.optional(Schema.Int.check(Schema.isGreaterThan(0)))

export interface HeraSqlCostDialOptions<Env> {
  /** The object's dial reader, built from its env (`HeraConfig.dialReaders().reader(...)`). */
  readonly variables: (env: Env) => HeraManagedVariables
  readonly name?: string | undefined
  /** The least time between reads, per isolate. Default `HERA_DIALS_DEFAULT_TTL_MS`. */
  readonly refreshMs?: number | undefined
}

export interface HeraSqlCostDial {
  readonly name: string
  /** The held reading; the code defaults until a read answers. */
  readonly current: () => HeraSqlCostThresholds
  /** Starts a read when one is due, and answers it; `undefined` otherwise. */
  readonly refresh: (env: unknown, nowMs: number) => Promise<void> | undefined
}

function make<Env>(options: HeraSqlCostDialOptions<Env>): HeraSqlCostDial {
  const group = dials({
    name: options.name ?? HERA_SQL_COST_VARIABLE,
    defaults: HERA_SQL_COST_DEFAULTS as { readonly rowsRead: number; readonly rowsWritten: number },
    overrides: Schema.Struct({ rowsRead: Bound, rowsWritten: Bound }),
  })
  const refreshMs = options.refreshMs ?? HERA_DIALS_DEFAULT_TTL_MS
  let held: HeraSqlCostThresholds = group.defaults
  let startedAt = Number.NEGATIVE_INFINITY
  let started = 0
  let applied = 0

  return {
    name: group.name,
    current: () => held,
    refresh: (env, nowMs) => {
      if (nowMs - startedAt < refreshMs) return undefined
      startedAt = nowMs
      const seq = ++started
      const apply = (values: HeraSqlCostThresholds) => {
        if (seq < applied) return
        applied = seq
        held = values
      }
      return Promise.resolve()
        .then(() => Effect.runPromise(group.read(options.variables(env as Env))))
        .then(
          (reading) => apply(reading.values),
          () => apply(group.defaults)
        )
    },
  }
}

export const HeraSqlCostDial = { make, variable: HERA_SQL_COST_VARIABLE } as const
