import * as Effect from "effect/Effect"
import { hasSqlTableTx } from "../sql/table-probe.js"
import { SyncTx } from "../sql/sync-effect.js"
import type { HeraSqlError, SyncEffect } from "../types.js"
import type { HeraSocketReplayOptions } from "./types.js"

/**
 * `_hera_socket_events`: the newest `maxEvents` published events.
 *
 * Invariants:
 *  - The first append creates the table; a read of an object without it answers an empty log.
 *  - Sequences are contiguous from 1 and the newest row is never trimmed, so the ends of the table are
 *    the floor and the head, and no counter is kept.
 */
const TABLE = "_hera_socket_events"

export interface StoredSocketEvent {
  readonly seq: number
  readonly event_json: string
}

export interface ReplayPage {
  readonly floor: number
  readonly head: number
  /** The events after the cursor, or `null` when the log cannot serve them all. */
  readonly events: ReadonlyArray<StoredSocketEvent> | null
}

export interface ReplayLog {
  /** Stores an event and answers its sequence. */
  readonly append: (eventJson: string) => Effect.Effect<number, HeraSqlError>
  readonly after: (cursor: number) => SyncEffect<ReplayPage, HeraSqlError>
}

export function makeReplayLog(options: HeraSocketReplayOptions): ReplayLog {
  const { db, maxEvents } = options
  if (!Number.isSafeInteger(maxEvents) || maxEvents <= 0) {
    throw new RangeError("HeraDurableSocket: replay.maxEvents must be a positive safe integer")
  }

  return {
    append: (eventJson) =>
      Effect.catchTag(
        db.transactSync(function* (tx) {
          yield* tx.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (seq INTEGER PRIMARY KEY, event_json TEXT NOT NULL)`)
          const [row] = yield* tx.query<{ readonly seq: number }>(
            `INSERT INTO ${TABLE} (seq, event_json) SELECT coalesce(max(seq), 0) + 1, ? FROM ${TABLE} RETURNING seq`,
            [eventJson]
          )
          const seq = Number(row!.seq)
          yield* tx.exec(`DELETE FROM ${TABLE} WHERE seq <= ?`, [seq - maxEvents])
          return seq
        }),
        "SyncTxAsyncViolationError",
        Effect.die
      ),
    after: (cursor) =>
      SyncTx.gen(function* () {
        if (!(yield* hasSqlTableTx(db, TABLE))) {
          return { floor: 0, head: 0, events: cursor === 0 ? [] : null }
        }
        const [ends] = yield* db.query<{ readonly floor: number; readonly head: number }>(
          `SELECT (SELECT min(seq) FROM ${TABLE}) AS floor, (SELECT max(seq) FROM ${TABLE}) AS head`
        )
        const floor = Number(ends?.floor ?? 0)
        const head = Number(ends?.head ?? 0)
        if (!Number.isSafeInteger(cursor) || cursor < Math.max(floor - 1, 0) || cursor > head) {
          return { floor, head, events: null }
        }
        const events = yield* db.query<StoredSocketEvent>(
          `SELECT seq, event_json FROM ${TABLE} WHERE seq > ? ORDER BY seq`,
          [cursor]
        )
        return { floor, head, events }
      }),
  }
}
