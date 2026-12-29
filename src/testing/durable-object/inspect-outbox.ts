import {
  HeraDurableObjectBase,
  type HeraOutboxRecord,
  type HeraStateOutboxRecord,
} from "../../server/durable-object/index.js";
import type { TestTenantDoHarness } from "./do-harness.js";
import {
  getLastActiveDoHarness,
  type InternalAnnotatedDoState,
  type TestDurableObjectHarness,
} from "./do-state-harness.js";
import {
  createSqlStorageAdapter,
  readOutboxFromSql,
  readStateOutboxFromSql,
} from "./sqlite-storage.js";

export type OutboxInspectionTarget =
  | HeraDurableObjectBase<any, any>
  | TestDurableObjectHarness
  | TestTenantDoHarness<any>
  | DurableObjectState
  | undefined;

/** Reads through the target's object when it has one, else straight from its SQLite storage. */
function inspect<Record>(
  target: OutboxInspectionTarget,
  fromObject: (instance: HeraDurableObjectBase<any, any>) => ReadonlyArray<Record>,
  fromSql: (sql: SqlStorage) => ReadonlyArray<Record>,
): ReadonlyArray<Record> {
  const effective = (target ?? getLastActiveDoHarness()) as OutboxInspectionTarget;
  if (typeof effective !== "object" || effective === null) {
    return [];
  }
  if (effective instanceof HeraDurableObjectBase) {
    return fromObject(effective);
  }
  if ("instance" in effective && effective.instance instanceof HeraDurableObjectBase) {
    return fromObject(effective.instance);
  }
  if ("sqliteDb" in effective && effective.sqliteDb !== undefined) {
    return fromSql(createSqlStorageAdapter(effective.sqliteDb));
  }
  const state = effective as InternalAnnotatedDoState;
  if (state.__heraDoInstance !== undefined) {
    return fromObject(state.__heraDoInstance);
  }
  if (state.__heraSqliteDb !== undefined) {
    return fromSql(createSqlStorageAdapter(state.__heraSqliteDb));
  }
  return typeof state.storage?.sql?.exec === "function" ? fromSql(state.storage.sql) : [];
}

/**
 * Inspects pending `_hera_outbox` records from a Hera Durable Object, `TestDurableObjectHarness`,
 * `TestTenantDoHarness`, or `DurableObjectState` (defaults to the most recently created test harness).
 */
export function inspectOutbox(target?: OutboxInspectionTarget): ReadonlyArray<HeraOutboxRecord> {
  return inspect(
    target,
    (instance) => instance.getPendingOutboxRecords() as ReadonlyArray<HeraOutboxRecord>,
    readOutboxFromSql,
  );
}

/** Inspects pending `_hera_state_outbox` records, oldest version first; takes what `inspectOutbox` takes. */
export function inspectStateOutbox(target?: OutboxInspectionTarget): ReadonlyArray<HeraStateOutboxRecord> {
  return inspect(target, (instance) => instance.getPendingStateOutboxRecords(), readStateOutboxFromSql);
}
