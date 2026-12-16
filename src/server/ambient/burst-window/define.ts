import { tablePrefix, wholeNumber } from "../options.js"
import { claimDueBurst, readNextFlushAt, settleBurst } from "./drain.js"
import { burstMigration, burstTables } from "./schema.js"
import { type BurstSettings, claimOnce, stageEvent } from "./stage.js"
import type { HeraBurstWindowDefinition, HeraBurstWindowOptions } from "./types.js"

/**
 * Declares a burst window over the calling object's SQLite. Throws `HeraAmbientConfigError` on an
 * option out of range; does no I/O.
 *
 * Invariants:
 *  - An event's dedup row, claim and message commit in the caller's transaction, or none does.
 *  - A `(scope, key, kind)` claim is granted once while it is remembered.
 *  - A burst flushes after the quiet period, never past the window after its first message, and at
 *    once when it is full or summoned. It never holds more than `maxMessages`.
 *  - A claimed burst takes no more messages. Its payloads are deleted by `settle`, or by the first
 *    `claimDue` after its last lease lapses, so none outlives the window and `maxAttempts` leases as
 *    long as `claimDue` runs at `nextFlushAt`.
 *  - It opens no transaction and arms no alarm: `nextFlushAt` is for the object's own job or slot.
 */
export function defineBurstWindow(options: HeraBurstWindowOptions = {}): HeraBurstWindowDefinition {
  const prefix = tablePrefix(options.tablePrefix ?? "ambient_burst")
  const quiescenceMs = wholeNumber("quiescenceMs", options.quiescenceMs ?? 20_000, 0)
  const settings: BurstSettings = {
    quiescenceMs,
    maxWindowMs: wholeNumber("maxWindowMs", options.maxWindowMs ?? 120_000, quiescenceMs),
    maxMessages: wholeNumber("maxMessages", options.maxMessages ?? 50, 1),
    leaseMs: wholeNumber("leaseMs", options.leaseMs ?? 90_000, 1),
    maxAttempts: wholeNumber("maxAttempts", options.maxAttempts ?? 2, 1),
    dedupTtlMs: wholeNumber("dedupTtlMs", options.dedupTtlMs ?? 86_400_000, 1),
  }
  const tables = burstTables(prefix)
  return Object.freeze<HeraBurstWindowDefinition>({
    migration: (version) => burstMigration(prefix, tables, version),
    stage: (tx, event, now) => stageEvent(tables, settings, tx, event, now),
    claimOnce: (tx, claim, now) => claimOnce(tables, settings, tx, claim, now),
    claimDue: (tx, now) => claimDueBurst(tables, settings, tx, now),
    settle: (tx, claimed) => settleBurst(tables, tx, claimed),
    nextFlushAt: (db) => readNextFlushAt(tables, db),
  })
}
