import { ensureColumns } from "../sql/ensure-columns.js"

const OUTBOX_TABLES = ["_hera_outbox", "_hera_outbox_dead_letter"] as const

/**
 * Adds the nullable `traceparent` column to an outbox table created before it existed. Rows already
 * stored keep NULL; only new writes carry a value. The caller holds the init transaction.
 */
export function ensureOutboxTraceColumns(sql: SqlStorage): void {
  for (const table of OUTBOX_TABLES) ensureColumns(sql, table, { traceparent: "TEXT" })
}
