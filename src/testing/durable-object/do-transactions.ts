import type { NodeSqliteDatabase } from "./sqlite-storage.js";

export interface TransactionRunner {
  readonly transactionSync: <T>(closure: () => T) => T;
  readonly transaction: <T>(closure: () => Promise<T>) => Promise<T>;
  readonly transactionCount: () => number;
  readonly rollbackCount: () => number;
}

/**
 * `storage.transactionSync` and `storage.transaction` over SQLite `SAVEPOINT`s. A savepoint name comes
 * from a counter, so a sync call inside an async transaction nests instead of colliding.
 */
export function createTransactionRunner(db: NodeSqliteDatabase): TransactionRunner {
  let started = 0;
  let rolledBack = 0;

  const begin = (): string => {
    started += 1;
    const savepoint = `hera_sp_${started}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    return savepoint;
  };
  const release = (savepoint: string): void => {
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  };
  const rollback = (savepoint: string): void => {
    rolledBack += 1;
    db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    release(savepoint);
  };

  return {
    transactionSync<T>(closure: () => T): T {
      const savepoint = begin();
      try {
        const result = closure();
        release(savepoint);
        return result;
      } catch (err) {
        rollback(savepoint);
        throw err;
      }
    },
    async transaction<T>(closure: () => Promise<T>): Promise<T> {
      const savepoint = begin();
      try {
        const result = await closure();
        release(savepoint);
        return result;
      } catch (err) {
        rollback(savepoint);
        throw err;
      }
    },
    transactionCount: () => started,
    rollbackCount: () => rolledBack,
  };
}
