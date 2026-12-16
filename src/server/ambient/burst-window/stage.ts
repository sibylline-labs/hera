import { SyncTx } from "../../durable-object/sql/sync-effect.js"
import type { HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientTx } from "../types.js"
import type { BurstTables } from "./schema.js"
import type { HeraBurstClaim, HeraBurstEvent, HeraBurstMessage, HeraBurstStaged } from "./types.js"

/** The window's settings, with every default applied. */
export interface BurstSettings {
  readonly quiescenceMs: number
  readonly maxWindowMs: number
  readonly maxMessages: number
  readonly leaseMs: number
  readonly maxAttempts: number
  readonly dedupTtlMs: number
}

interface OpenBurst {
  readonly id: number
  readonly first_at: number
  readonly flush_at: number
  readonly size: number
}

/** Forgets the event ids and claims older than the dedup window. */
function prune(tables: BurstTables, settings: BurstSettings, tx: HeraAmbientTx, now: number) {
  return SyncTx.gen(function* () {
    yield* tx.exec(`DELETE FROM ${tables.events} WHERE at <= ?`, [now - settings.dedupTtlMs])
    yield* tx.exec(`DELETE FROM ${tables.claims} WHERE at <= ?`, [now - settings.dedupTtlMs])
  })
}

function takeClaim(
  tables: BurstTables,
  tx: HeraAmbientTx,
  claim: HeraBurstClaim,
  now: number
): SyncEffect<boolean, HeraSqlError> {
  const insert = tx.exec(
    `INSERT INTO ${tables.claims} (scope, key, kind, at) VALUES (?, ?, ?, ?)
     ON CONFLICT (scope, key, kind) DO NOTHING RETURNING at`,
    [claim.scope, claim.key, claim.kind, now]
  )
  return SyncTx.map(insert, (result) => result.rows.length > 0)
}

export function claimOnce(
  tables: BurstTables,
  settings: BurstSettings,
  tx: HeraAmbientTx,
  claim: HeraBurstClaim,
  now: number
): SyncEffect<boolean, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* prune(tables, settings, tx, now)
    return yield* takeClaim(tables, tx, claim, now)
  })
}

/**
 * When a burst that just took a message flushes: now when it is full or summoned, else once quiet,
 * never past the window after its first message. A time already reached stands, so a late message
 * cannot push back a burst that is waiting to be claimed.
 */
export function flushTime(
  settings: Pick<BurstSettings, "quiescenceMs" | "maxWindowMs" | "maxMessages">,
  burst: { readonly firstAt: number; readonly size: number; readonly flushAt: number | null },
  immediate: boolean,
  now: number
): number {
  if (burst.flushAt !== null && burst.flushAt <= now) return burst.flushAt
  if (immediate || burst.size >= settings.maxMessages) return now
  return Math.min(now + settings.quiescenceMs, burst.firstAt + settings.maxWindowMs)
}

/** Appends to the thread's open burst, or opens one. A full burst is closed first. */
function buffer(
  tables: BurstTables,
  settings: BurstSettings,
  tx: HeraAmbientTx,
  event: HeraBurstEvent,
  message: HeraBurstMessage,
  now: number
) {
  return SyncTx.gen(function* () {
    const thread = event.thread ?? null
    const immediate = message.immediate === true
    const found = (yield* tx.query<OpenBurst>(
      `SELECT id, first_at, flush_at, size FROM ${tables.bursts} WHERE open = 1 AND scope = ? AND thread IS ?`,
      [event.scope, thread]
    ))[0]
    const full = found !== undefined && found.size >= settings.maxMessages
    if (full) {
      yield* tx.exec(`UPDATE ${tables.bursts} SET open = 0 WHERE id = ?`, [found.id])
    }
    const open = full ? undefined : found
    const burst = { firstAt: open?.first_at ?? now, size: (open?.size ?? 0) + 1, flushAt: open?.flush_at ?? null }
    const flushAt = flushTime(settings, burst, immediate, now)
    let burstId: number
    if (open === undefined) {
      const created = yield* tx.exec(
        `INSERT INTO ${tables.bursts} (scope, thread, first_at, flush_at, size, open, attempts)
         VALUES (?, ?, ?, ?, 1, 1, 0) RETURNING id`,
        [event.scope, thread, now, flushAt]
      )
      burstId = Number(created.rows[0]?.id)
    } else {
      burstId = open.id
      yield* tx.exec(`UPDATE ${tables.bursts} SET flush_at = ?, size = ? WHERE id = ?`, [flushAt, burst.size, burstId])
    }
    yield* tx.exec(`INSERT INTO ${tables.messages} (burst_id, event_id, at, payload) VALUES (?, ?, ?, ?)`, [
      burstId,
      event.eventId,
      now,
      message.payload,
    ])
    return { burstId, flushAt }
  })
}

/** Dedupes one event, takes its claim and buffers its message, all in the caller's transaction. */
export function stageEvent(
  tables: BurstTables,
  settings: BurstSettings,
  tx: HeraAmbientTx,
  event: HeraBurstEvent,
  now: number
): SyncEffect<HeraBurstStaged, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* prune(tables, settings, tx, now)
    const fresh = yield* tx.exec(
      `INSERT INTO ${tables.events} (event_id, at) VALUES (?, ?) ON CONFLICT (event_id) DO NOTHING RETURNING at`,
      [event.eventId, now]
    )
    if (fresh.rows.length === 0) {
      return { status: "duplicate", by: "event" } satisfies HeraBurstStaged
    }
    if (event.claim !== undefined) {
      const claimed = yield* takeClaim(tables, tx, { ...event.claim, scope: event.scope }, now)
      if (!claimed) return { status: "duplicate", by: "claim" } satisfies HeraBurstStaged
    }
    if (event.message === undefined) {
      return { status: "accepted" } satisfies HeraBurstStaged
    }
    const buffered = yield* buffer(tables, settings, tx, event, event.message, now)
    return { status: "buffered", ...buffered } satisfies HeraBurstStaged
  })
}
