import * as Effect from "effect/Effect"
import type { HeraLogger } from "../../../core/logger/index.js"
import { normalizeSqlShape } from "./sql-shape.js"
import type { HeraSqlCostDial } from "./sql-cost-dial.js"
import { HERA_SQL_COST_DEFAULTS, type HeraSqlCostThresholds } from "./sql-cost-thresholds.js"
import { readSqlCursor } from "./storage-adapter.js"

export { HERA_SQL_COST_DEFAULTS, type HeraSqlCostThresholds }

/** The `this.db` call a sample measures: a statement (`exec`, `query`) or a transaction frame. */
export type HeraSqlCostOp = "exec" | "query" | "transactSync" | "transactWithOutbox"

export interface HeraSqlCostSample {
  readonly kind: "statement" | "frame"
  readonly op: HeraSqlCostOp
  readonly rowsRead: number
  readonly rowsWritten: number
  /** Literal-free SQL text (`normalizeSqlShape`); a frame carries its heaviest statement's. */
  readonly sqlShape: string
  readonly hot: boolean
}

/**
 * `sqlCost` on a Durable Object's options. `thresholds` is read on every sample, so a getter can
 * follow a managed dial the object already holds; an unreadable field falls back to
 * {@link HERA_SQL_COST_DEFAULTS}. A `HeraSqlCostDial` follows a Logfire managed variable.
 * `observe` receives every sample, hot or not.
 */
export interface HeraSqlCostOptions {
  readonly thresholds?: HeraSqlCostThresholds | (() => HeraSqlCostThresholds) | HeraSqlCostDial | undefined
  readonly observe?: ((sample: HeraSqlCostSample) => void) | undefined
}

export const HERA_SQL_HOT_QUERY = "hera.sql_hot_query" as const

interface FrameTally {
  rowsRead: number
  rowsWritten: number
  heaviest: number
  heaviestSql: string | undefined
}

export interface SqlCostCounts {
  readonly rowsRead: number
  readonly rowsWritten: number
}

/** Meters one object's `this.db`. It never receives bound parameters: only SQL text and counts. */
export interface HeraSqlCostMeter {
  readonly statement: (op: "exec" | "query", sql: string, counts: SqlCostCounts) => Effect.Effect<void>
  /** Opens a frame. Calling the returned close pops it at once, adds its totals to any enclosing frame, and returns its sample. */
  readonly openFrame: () => (op: "transactSync" | "transactWithOutbox") => Effect.Effect<void>
}

function bound(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** What the object gives a dial to read with: its env and its clock. */
export interface HeraSqlCostHost {
  readonly env: unknown
  readonly now: () => number
}

function readThresholds(
  source: HeraSqlCostOptions["thresholds"],
  host: HeraSqlCostHost | undefined
): { rowsRead: number; rowsWritten: number } {
  let raw: HeraSqlCostThresholds | undefined
  try {
    if (typeof source === "function") raw = source()
    else if (source !== undefined && "refresh" in source) {
      if (host !== undefined) void source.refresh(host.env, host.now())
      raw = source.current()
    } else raw = source
  } catch {
    raw = undefined
  }
  return {
    rowsRead: bound(raw?.rowsRead, HERA_SQL_COST_DEFAULTS.rowsRead),
    rowsWritten: bound(raw?.rowsWritten, HERA_SQL_COST_DEFAULTS.rowsWritten),
  }
}

export function createSqlCostMeter(
  logger: HeraLogger,
  options?: HeraSqlCostOptions,
  host?: HeraSqlCostHost
): HeraSqlCostMeter {
  const frames: Array<FrameTally> = []

  const sample = (
    kind: HeraSqlCostSample["kind"],
    op: HeraSqlCostOp,
    counts: SqlCostCounts,
    sql: string | undefined
  ): Effect.Effect<void> => {
    const limits = readThresholds(options?.thresholds, host)
    const hot = counts.rowsRead >= limits.rowsRead || counts.rowsWritten >= limits.rowsWritten
    if (!hot && options?.observe === undefined) return Effect.void
    const sqlShape = sql === undefined ? "" : normalizeSqlShape(sql)
    options?.observe?.({ kind, op, rowsRead: counts.rowsRead, rowsWritten: counts.rowsWritten, sqlShape, hot })
    return hot
      ? logger.warn(HERA_SQL_HOT_QUERY, {
          op,
          rows_read: counts.rowsRead,
          rows_written: counts.rowsWritten,
          sql_shape: sqlShape,
        })
      : Effect.void
  }

  return {
    statement: (op, sql, counts) =>
      Effect.suspend(() => {
        const frame = frames[frames.length - 1]
        if (frame !== undefined) {
          frame.rowsRead += counts.rowsRead
          frame.rowsWritten += counts.rowsWritten
          const weight = counts.rowsRead + counts.rowsWritten
          if (frame.heaviestSql === undefined || weight > frame.heaviest) {
            frame.heaviest = weight
            frame.heaviestSql = sql
          }
        }
        return sample("statement", op, counts, sql)
      }),
    openFrame: () => {
      const frame: FrameTally = { rowsRead: 0, rowsWritten: 0, heaviest: 0, heaviestSql: undefined }
      frames.push(frame)
      let closed = false
      // The pop runs when close is called, not when its Effect runs, so the stack stays balanced on every exit.
      return (op) => {
        if (closed) return Effect.void
        closed = true
        const index = frames.lastIndexOf(frame)
        if (index !== -1) frames.splice(index, 1)
        const parent = frames[frames.length - 1]
        if (parent !== undefined) {
          parent.rowsRead += frame.rowsRead
          parent.rowsWritten += frame.rowsWritten
          if (frame.heaviestSql !== undefined && (parent.heaviestSql === undefined || frame.heaviest > parent.heaviest)) {
            parent.heaviest = frame.heaviest
            parent.heaviestSql = frame.heaviestSql
          }
        }
        return Effect.suspend(() => sample("frame", op, frame, frame.heaviestSql))
      }
    },
  }
}

/** The slice of `SqlStorage` a plane that writes its own SQL uses. */
export interface MeteredSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> }
}

/**
 * Raw `storage.sql`, with each statement drained and sampled on the object's SQL cost meter as an `exec`.
 * Unlike `this.db` it never initialises Hera's storage, so a table Hera does not own (Pi's) can be read,
 * or an agent table written, on an object with no migrations. `storage.sql` is read per statement, never here.
 */
export function meteredSql(storage: Pick<DurableObjectStorage, "sql">, meter: HeraSqlCostMeter): MeteredSql {
  return {
    exec(query, ...bindings) {
      const result = readSqlCursor(storage.sql, query, bindings)
      Effect.runSync(meter.statement("exec", query, result))
      return { toArray: () => [...result.rows] }
    },
  }
}
