import { createRequire } from "node:module";
import type { HeraOutboxRecord, HeraStateOutboxRecord } from "../../server/durable-object/index.js";
import { coerceOutboxRow as serverCoerceOutboxRow, type RawOutboxSqlRow } from "../../server/durable-object/outbox/schema.js";
import { OUTBOX_COLUMNS } from "../../server/durable-object/outbox/store.js";
import { readPendingStateRecords } from "../../server/durable-object/outbox/state-store.js";
import { hasSqlTable } from "../../server/durable-object/sql/storage-adapter.js";
import { splitSqlStatements } from "./sql-statements.js";

export interface NodeSqliteStatement {
  all(
    ...params: ReadonlyArray<unknown>
  ): ReadonlyArray<Record<string, unknown>>;
  get(...params: ReadonlyArray<unknown>): Record<string, unknown> | undefined;
}

export interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

let cachedDatabaseSyncCtor: (new (path: string) => NodeSqliteDatabase) | undefined;

export function getDatabaseSyncCtor(): new (path: string) => NodeSqliteDatabase {
  if (cachedDatabaseSyncCtor === undefined) {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as {
      DatabaseSync: new (path: string) => NodeSqliteDatabase;
    };
    cachedDatabaseSyncCtor = mod.DatabaseSync;
  }
  return cachedDatabaseSyncCtor;
}

export function normalizeSeedSqlStatements(
  seedSql: string | ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (seedSql === undefined) {
    return [];
  }
  const rawList = typeof seedSql === "string" ? [seedSql] : seedSql;
  const statements: Array<string> = [];
  for (const chunk of rawList) {
    for (const part of chunk.split(";")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
    }
  }
  return statements;
}

/** The server's row coercer, so a column added to `_hera_outbox` reaches the harness with it. */
export function coerceOutboxRow(row: Record<string, unknown>): HeraOutboxRecord {
  return serverCoerceOutboxRow(row as unknown as RawOutboxSqlRow) as HeraOutboxRecord;
}

/** Pending outbox records read straight from storage; none when the table was never created. */
export function readOutboxFromSql(sql: SqlStorage): ReadonlyArray<HeraOutboxRecord> {
  if (!hasSqlTable(sql, "_hera_outbox")) {
    return [];
  }
  return sql
    .exec(
      `SELECT ${OUTBOX_COLUMNS} FROM _hera_outbox ORDER BY created_at ASC, id ASC`,
    )
    .toArray()
    .map((row) => coerceOutboxRow(row as Record<string, unknown>));
}

export function readOutboxFromSqliteDb(
  sqliteDb: NodeSqliteDatabase,
): ReadonlyArray<HeraOutboxRecord> {
  return readOutboxFromSql(createSqlStorageAdapter(sqliteDb));
}

/** Pending states read straight from storage; none when the table was never created. */
export function readStateOutboxFromSql(sql: SqlStorage): ReadonlyArray<HeraStateOutboxRecord> {
  return hasSqlTable(sql, "_hera_state_outbox") ? readPendingStateRecords(sql) : [];
}

type Row = Record<string, unknown>;

function makeCursor(rows: ReadonlyArray<Row>, rowsWritten: number) {
  const columnNames = rows.length > 0 ? Object.keys(rows[0]!) : [];
  let position = 0;
  const cursor = {
    columnNames,
    rowsRead: rows.length,
    rowsWritten,
    next: (): IteratorResult<Row> =>
      position < rows.length
        ? { done: false, value: rows[position++]! }
        : { done: true, value: undefined },
    toArray: () => rows,
    one: () => {
      if (rows.length !== 1) {
        throw new Error(`Expected exactly 1 row, got ${rows.length}`);
      }
      return rows[0]!;
    },
    raw: () => rows.map((r) => columnNames.map((col) => r[col])),
    [Symbol.iterator]: () => cursor,
  };
  return cursor;
}

export function createSqlStorageAdapter(db: NodeSqliteDatabase): SqlStorage {
  return {
    exec(query: string, ...bindings: ReadonlyArray<unknown>) {
      // `total_changes()` before and after, not `changes()`: a read leaves `changes()` at the last write's count.
      const totalChanges = () => Number(db.prepare("SELECT total_changes() AS c").get()?.c ?? 0);
      const before = totalChanges();
      // `prepare` runs only the first statement of a string, so each one is prepared on its own.
      let rows: ReadonlyArray<Row> = [];
      let bound = 0;
      for (const statement of splitSqlStatements(query)) {
        const own = bindings.slice(bound, bound + statement.placeholders);
        bound += statement.placeholders;
        rows = db
          .prepare(statement.text)
          .all(...own)
          .map((row) => ({ ...row }));
      }
      return makeCursor(rows, totalChanges() - before);
    },
  } as unknown as SqlStorage;
}
