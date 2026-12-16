import { SyncTx } from "../../durable-object/sql/sync-effect.js"
import type { HeraMigration, HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"
import { HeraAmbientParamError } from "./errors.js"
import { boundParam, type ResolvedSpecs } from "./specs.js"
import type { HeraAmbientParamResolved, HeraAmbientParamState, HeraAmbientParamTarget } from "./types.js"

export interface ParamsContext {
  readonly table: string
  readonly specs: ResolvedSpecs
}

export interface ParamWrite {
  readonly key: string
  readonly actor: string
}

type Level = "org" | "scope"

interface ParamRow {
  readonly level: Level
  readonly key: string
  /** `null` once reset: the row then only says who reset it. */
  readonly value: number | null
  readonly actor: string
  readonly updated_at: number
}

export function paramsMigration(table: string, version: number): HeraMigration {
  return {
    version,
    name: table,
    sql: `CREATE TABLE ${table} (
      level TEXT NOT NULL,
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      value INTEGER,
      actor TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (level, scope, key)
    )`,
  }
}

const levelOf = (target: HeraAmbientParamTarget): Level => (target === "org" ? "org" : "scope")
/** The org's rows have no scope; `level` keeps them apart from a scope whose name is empty. */
const scopeOf = (target: HeraAmbientParamTarget): string => (target === "org" ? "" : target.scope)
const trustOf = (target: HeraAmbientParamTarget) => (target === "org" ? "internal" : target.trust)

/** The override, else the org default, else the declared one, held to the bounds the target allows. */
function resolveState(
  spec: HeraAmbientParamResolved,
  target: HeraAmbientParamTarget,
  own: ParamRow | undefined,
  org: ParamRow | undefined
): HeraAmbientParamState {
  const held = [own, org].find((row) => row !== undefined && row.value !== null)
  return {
    value: boundParam(spec, held?.value ?? spec.default, trustOf(target)),
    source: held?.level ?? "default",
    actor: own?.actor ?? null,
    updatedAt: own?.updated_at ?? null,
  }
}

export function inspectParams(
  { table, specs }: ParamsContext,
  db: HeraAmbientReader,
  target: HeraAmbientParamTarget
): SyncEffect<Readonly<Record<string, HeraAmbientParamState>>, HeraSqlError> {
  const read = db.query<ParamRow>(
    `SELECT level, key, value, actor, updated_at FROM ${table}
     WHERE (level = 'org' AND scope = '') OR (level = ? AND scope = ?)`,
    [levelOf(target), scopeOf(target)]
  )
  return SyncTx.map(read, (rows) => {
    const find = (level: Level, key: string) => rows.find((row) => row.level === level && row.key === key)
    return Object.fromEntries(
      Object.entries(specs).map(([key, spec]) => [
        key,
        resolveState(spec, target, find(levelOf(target), key), find("org", key)),
      ])
    )
  })
}

export function readParams(
  context: ParamsContext,
  db: HeraAmbientReader,
  target: HeraAmbientParamTarget
): SyncEffect<Readonly<Record<string, number>>, HeraSqlError> {
  return SyncTx.map(inspectParams(context, db, target), (states) =>
    Object.fromEntries(Object.entries(states).map(([key, state]) => [key, state.value]))
  )
}

/**
 * Writes one setting at its target. `next` answers the value to store from the one in force, or
 * `null` to inherit. A stored value already respects the target's ceiling, so a scope that later
 * becomes `internal` does not jump to what someone asked for while it was not.
 */
export function writeParam(
  context: ParamsContext,
  tx: HeraAmbientTx,
  target: HeraAmbientParamTarget,
  change: ParamWrite,
  next: (current: number) => number | null,
  now: number
): SyncEffect<number, HeraAmbientParamError | HeraSqlError> {
  return SyncTx.gen(function* () {
    const spec = Object.hasOwn(context.specs, change.key) ? context.specs[change.key] : undefined
    if (spec === undefined) {
      return yield* new HeraAmbientParamError({ reason: "unknown_key" })
    }
    const current = (yield* readParams(context, tx, target))[change.key] ?? spec.default
    const wanted = next(current)
    if (wanted !== null && !Number.isFinite(wanted)) {
      return yield* new HeraAmbientParamError({ reason: "not_a_number" })
    }
    const stored = wanted === null ? null : boundParam(spec, wanted, trustOf(target))
    yield* tx.exec(
      `INSERT INTO ${context.table} (level, scope, key, value, actor, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (level, scope, key) DO UPDATE SET value = excluded.value, actor = excluded.actor,
         updated_at = excluded.updated_at`,
      [levelOf(target), scopeOf(target), change.key, stored, change.actor, now]
    )
    return stored ?? (yield* readParams(context, tx, target))[change.key] ?? spec.default
  })
}
