/**
 * Adds each missing column to a table created before it existed. Idempotent: SQLite refuses a second
 * `ADD COLUMN`, so the table is probed first. The caller holds the init transaction.
 */
export function ensureColumns(sql: SqlStorage, table: string, columns: Readonly<Record<string, string>>): void {
  const present = new Set(
    sql
      .exec(`PRAGMA table_info(${table})`)
      .toArray()
      .map((row) => (row as { readonly name?: unknown }).name)
  )
  for (const [column, type] of Object.entries(columns)) {
    if (!present.has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).toArray()
  }
}
