import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { HeraCacheStored } from "../../../core/cache/index.js"
import { assertMaxEntries, assertPositiveMs } from "../../../core/cache/windows.js"
import { fn } from "../../../core/fn/index.js"
import { wrapSqlError } from "../sql/storage-adapter.js"
import { SyncTx } from "../sql/sync-effect.js"
import { hasSqlTableTx } from "../sql/table-probe.js"
import { type HeraKeyedSqlClient, HeraSqlError, type SyncEffect } from "../types.js"

/**
 * `HeraDurableCache.make`: successes kept in a Durable Object's own SQLite, so they outlive the isolate.
 *
 * Invariants:
 *  - Construction and reads write nothing. The first `set` creates `_hera_cache` (and, on an untouched
 *    object, Hera's own tables); until then every read is a miss.
 *  - Every statement goes through `this.db`, so a purged object refuses a late `set` and the table
 *    does not come back.
 *  - A `set` is one transaction: it decides on what is stored, never on a count kept from an earlier
 *    write, so other instances and fibers cannot skew the cap, and one that fails changes nothing.
 *  - A row that is not JSON, or that the schema refuses, is a miss; the next `set` replaces it.
 *  - A `set` drops the expired rows. One that added a key leaves at most `maxEntries` rows in the
 *    namespace: it drops those that expire soonest, never the one it wrote. Recency is not recorded,
 *    because a read would have to write.
 */

/** The cap when `maxEntries` is not given: a `set` that adds a key counts the namespace, and this keeps
 *  its transaction under the 250 rows read at which `hera.sql_hot_query` fires. */
export const HERA_DURABLE_CACHE_DEFAULT_MAX_ENTRIES = 200

const HERA_CACHE_TABLE = "_hera_cache"

const HERA_CACHE_DDL = `CREATE TABLE IF NOT EXISTS ${HERA_CACHE_TABLE} (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  stored_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS _hera_cache_expiry ON ${HERA_CACHE_TABLE} (namespace, expires_at)`

/** The part of a Hera Durable Object's `this.db` the cache uses. */
export type HeraDurableCacheDb = Pick<HeraKeyedSqlClient, "query" | "transactSync" | "isInitialized">

export interface HeraDurableCacheOptions<V> {
  readonly db: HeraDurableCacheDb
  /** Separates this cache's keys from others in the object. Build one cache per namespace. */
  readonly namespace: string
  /** Encodes a value to JSON and decodes it back; it may not require a service. */
  readonly schema: Schema.Codec<V, unknown>
  /** How long a row is kept, in ms: a positive finite number. */
  readonly ttlMs: number
  /** The most rows kept in the namespace (default `HERA_DURABLE_CACHE_DEFAULT_MAX_ENTRIES`). */
  readonly maxEntries?: number | undefined
}

export interface HeraDurableCacheInstance<V> {
  /** The stored value and when it was stored, or `None`. */
  readonly get: (key: string) => Effect.Effect<Option.Option<HeraCacheStored<V>>, HeraSqlError>
  /** Stores `value` as of `storedAt` (default now), which must be finite. Not for use inside `transactSync`. */
  readonly set: (key: string, value: V, storedAt?: number) => Effect.Effect<void, HeraSqlError>
  readonly delete: (key: string) => Effect.Effect<void, HeraSqlError>
  /** Drops every key of the namespace. */
  readonly clear: () => Effect.Effect<void, HeraSqlError>
}

interface CacheRow {
  readonly value_json: string
  readonly stored_at: number
}

/** Builds the cache. Touches no storage; throws `RangeError` for an option out of range. */
export function makeHeraDurableCache<V>(options: HeraDurableCacheOptions<V>): HeraDurableCacheInstance<V> {
  const { db, namespace, ttlMs } = options
  const maxEntries = options.maxEntries ?? HERA_DURABLE_CACHE_DEFAULT_MAX_ENTRIES
  if (namespace.length === 0) throw new RangeError("HeraDurableCache: namespace must not be empty")
  assertPositiveMs("HeraDurableCache", "ttlMs", ttlMs)
  assertMaxEntries("HeraDurableCache", maxEntries)

  // `toCodecJson` first: a bare `Schema.Date` encodes to a `Date`, which JSON text does not give back.
  const codec = Schema.fromJsonString(Schema.toCodecJson(options.schema))
  const decode = Schema.decodeUnknownOption(codec)
  const encode = Schema.encodeSync(codec)

  const hasTable: SyncEffect<boolean, HeraSqlError> = SyncTx.flatMap(
    SyncTx.sync(db.isInitialized),
    (initialized): SyncEffect<boolean, HeraSqlError> =>
      initialized ? hasSqlTableTx(db, HERA_CACHE_TABLE) : SyncTx.succeed(false)
  )

  const remove = (where: string, params: ReadonlyArray<unknown>): Effect.Effect<unknown, HeraSqlError> =>
    db.query(`DELETE FROM ${HERA_CACHE_TABLE} WHERE namespace = ? AND ${where}`, [namespace, ...params])

  // `now` is an argument: the body of a transaction does not see the caller's clock.
  const write = (key: string, valueJson: string, storedAt: number, now: number) =>
    db.transactSync(function* (tx) {
      yield* tx.exec(HERA_CACHE_DDL)
      const present = yield* tx.query(`SELECT 1 AS present FROM ${HERA_CACHE_TABLE} WHERE namespace = ? AND key = ?`, [namespace, key])
      yield* tx.exec(
        `INSERT INTO ${HERA_CACHE_TABLE} (namespace, key, value_json, stored_at, expires_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value_json = excluded.value_json, stored_at = excluded.stored_at, expires_at = excluded.expires_at`,
        [namespace, key, valueJson, storedAt, storedAt + ttlMs]
      )
      yield* tx.exec(`DELETE FROM ${HERA_CACHE_TABLE} WHERE namespace = ? AND expires_at < ? AND key <> ?`, [namespace, now, key])
      // A refresh cannot outgrow the cap, so only a new key pays for the count.
      if (present.length > 0) return
      const [counted] = yield* tx.query<{ readonly n: number }>(
        `SELECT count(*) AS n FROM ${HERA_CACHE_TABLE} WHERE namespace = ?`,
        [namespace]
      )
      const excess = Number(counted?.n ?? 0) - maxEntries
      if (excess <= 0) return
      yield* tx.exec(
        `DELETE FROM ${HERA_CACHE_TABLE} WHERE namespace = ? AND key IN
           (SELECT key FROM ${HERA_CACHE_TABLE} WHERE namespace = ? AND key <> ? ORDER BY expires_at LIMIT ?)`,
        [namespace, namespace, key, excess]
      )
    })

  return {
    get: fn("HeraDurableCache.get")(function* (key: string) {
      if (!(yield* hasTable)) return Option.none()
      const [row] = yield* db.query<CacheRow>(
        `SELECT value_json, stored_at FROM ${HERA_CACHE_TABLE} WHERE namespace = ? AND key = ? AND expires_at >= ?`,
        [namespace, key, yield* Clock.currentTimeMillis]
      )
      if (row === undefined) return Option.none()
      return Option.map(decode(row.value_json), (value) => ({ value, storedAt: Number(row.stored_at) }))
    }),
    set: fn("HeraDurableCache.set")(function* (key: string, value: V, storedAt?: number) {
      const now = yield* Clock.currentTimeMillis
      const at = storedAt ?? now
      if (!Number.isFinite(at)) {
        return yield* new HeraSqlError({ operation: "HeraDurableCache.set", reason: "storedAt must be a finite number" })
      }
      const valueJson = yield* SyncTx.try({
        try: () => encode(value),
        catch: wrapSqlError("HeraDurableCache.set", "Encoding failed", "The value failed schema encoding"),
      })
      yield* Effect.catchTag(write(key, valueJson, at, now), "SyncTxAsyncViolationError", Effect.die)
    }),
    delete: fn("HeraDurableCache.delete")(function* (key: string) {
      if (yield* hasTable) yield* remove("key = ?", [key])
    }),
    clear: fn("HeraDurableCache.clear")(function* () {
      if (yield* hasTable) yield* remove("1 = 1", [])
    }),
  }
}
