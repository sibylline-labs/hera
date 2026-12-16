import type { HeraMigration } from "../../durable-object/types.js"

export interface BurstTables {
  readonly events: string
  readonly claims: string
  readonly bursts: string
  readonly messages: string
}

export function burstTables(prefix: string): BurstTables {
  return {
    events: `${prefix}_events`,
    claims: `${prefix}_claims`,
    bursts: `${prefix}_bursts`,
    messages: `${prefix}_messages`,
  }
}

export function burstMigration(prefix: string, tables: BurstTables, version: number): HeraMigration {
  return {
    version,
    name: `${prefix}_window`,
    sql: [
      `CREATE TABLE ${tables.events} (event_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
      `CREATE INDEX ${tables.events}_at ON ${tables.events} (at)`,
      `CREATE TABLE ${tables.claims} (
        scope TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (scope, key, kind)
      )`,
      `CREATE INDEX ${tables.claims}_at ON ${tables.claims} (at)`,
      `CREATE TABLE ${tables.bursts} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        thread TEXT,
        first_at INTEGER NOT NULL,
        flush_at INTEGER NOT NULL,
        size INTEGER NOT NULL,
        open INTEGER NOT NULL,
        attempts INTEGER NOT NULL
      )`,
      `CREATE INDEX ${tables.bursts}_flush_at ON ${tables.bursts} (flush_at)`,
      `CREATE INDEX ${tables.bursts}_open ON ${tables.bursts} (scope, thread) WHERE open = 1`,
      `CREATE TABLE ${tables.messages} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        burst_id INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        payload TEXT NOT NULL
      )`,
      `CREATE INDEX ${tables.messages}_burst ON ${tables.messages} (burst_id)`,
    ],
  }
}
