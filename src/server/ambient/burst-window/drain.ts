import { SyncTx } from "../../durable-object/sql/sync-effect.js"
import type { HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"
import type { BurstTables } from "./schema.js"
import type { BurstSettings } from "./stage.js"
import type { HeraBurstClaimed, HeraClaimedBurst } from "./types.js"

interface DueBurst {
  readonly id: number
  readonly scope: string
  readonly thread: string | null
  readonly first_at: number
  readonly attempts: number
}

/** Deletes the bursts whose last lease lapsed, payloads first, and answers how many. */
function purgeSpent(tables: BurstTables, settings: BurstSettings, tx: HeraAmbientTx, now: number) {
  return SyncTx.gen(function* () {
    const spent = "flush_at <= ? AND attempts >= ?"
    const params = [now, settings.maxAttempts]
    yield* tx.exec(
      `DELETE FROM ${tables.messages} WHERE burst_id IN (SELECT id FROM ${tables.bursts} WHERE ${spent})`,
      params
    )
    const purged = yield* tx.exec(`DELETE FROM ${tables.bursts} WHERE ${spent} RETURNING id`, params)
    return purged.rows.length
  })
}

export function claimDueBurst(
  tables: BurstTables,
  settings: BurstSettings,
  tx: HeraAmbientTx,
  now: number
): SyncEffect<HeraBurstClaimed, HeraSqlError> {
  return SyncTx.gen(function* () {
    const purged = yield* purgeSpent(tables, settings, tx, now)
    const due = (yield* tx.query<DueBurst>(
      `SELECT id, scope, thread, first_at, attempts FROM ${tables.bursts}
       WHERE flush_at <= ? ORDER BY flush_at, id LIMIT 1`,
      [now]
    ))[0]
    if (due === undefined) {
      return { burst: null, purged } satisfies HeraBurstClaimed
    }
    const attempt = due.attempts + 1
    const leaseUntil = now + settings.leaseMs
    yield* tx.exec(`UPDATE ${tables.bursts} SET open = 0, attempts = ?, flush_at = ? WHERE id = ?`, [
      attempt,
      leaseUntil,
      due.id,
    ])
    const messages = yield* tx.query<HeraClaimedBurst["messages"][number]>(
      `SELECT event_id AS eventId, at, payload FROM ${tables.messages} WHERE burst_id = ? ORDER BY id`,
      [due.id]
    )
    const { id, scope, thread } = due
    const burst = { id, attempt, scope, thread, firstAt: due.first_at, leaseUntil, messages }
    return { burst, purged } satisfies HeraBurstClaimed
  })
}

export function settleBurst(
  tables: BurstTables,
  tx: HeraAmbientTx,
  claimed: Pick<HeraClaimedBurst, "id" | "attempt">
): SyncEffect<boolean, HeraSqlError> {
  return SyncTx.gen(function* () {
    const settled = yield* tx.exec(
      `DELETE FROM ${tables.bursts} WHERE id = ? AND open = 0 AND attempts = ? RETURNING id`,
      [claimed.id, claimed.attempt]
    )
    if (settled.rows.length === 0) return false
    yield* tx.exec(`DELETE FROM ${tables.messages} WHERE burst_id = ?`, [claimed.id])
    return true
  })
}

export function readNextFlushAt(
  tables: BurstTables,
  db: HeraAmbientReader
): SyncEffect<number | null, HeraSqlError> {
  const read = db.query<{ readonly at: number | null }>(`SELECT MIN(flush_at) AS at FROM ${tables.bursts}`)
  return SyncTx.map(read, (rows) => rows[0]?.at ?? null)
}
