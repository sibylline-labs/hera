/**
 * What a simulated node keeps across a crash. Values are JSON: both implementations refuse anything
 * else, so a suite that passes in the browser stores the same thing over a Durable Object.
 */
export interface DoStorage {
  readonly get: <T = unknown>(key: string) => T | undefined;
  readonly put: (key: string, value: unknown) => void;
  readonly delete: (key: string) => boolean;
  /** Entries whose key starts with `prefix`, in key order. */
  readonly list: <T = unknown>(prefix?: string) => ReadonlyArray<readonly [key: string, value: T]>;
  /** Runs `closure`; a throw undoes every write it made and is rethrown. */
  readonly transactionSync: <T>(closure: () => T) => T;
}

function copyJson(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(copyJson);
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined) continue;
        // Plain assignment to `__proto__` would set the prototype and lose the entry.
        if (key === "__proto__") {
          Object.defineProperty(copy, key, { value: copyJson(item), enumerable: true, configurable: true, writable: true });
        } else {
          copy[key] = copyJson(item);
        }
      }
      return copy;
    }
  }
  throw new Error(`DoStorage holds JSON values only, got ${typeof value === "number" ? String(value) : typeof value}`);
}

function sortedEntries<T>(entries: Iterable<readonly [string, unknown]>, prefix: string): ReadonlyArray<readonly [string, T]> {
  return [...entries]
    .filter(([key]) => key.startsWith(prefix))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => [key, value as T] as const);
}

/** `DoStorage` in a `Map`: no host module, so it runs in a browser. The kernel's default. */
export function makeMemoryDoStorage(): DoStorage {
  let entries = new Map<string, unknown>();
  return {
    get: <T>(key: string) => (entries.has(key) ? (copyJson(entries.get(key)) as T) : undefined),
    put: (key, value) => {
      entries.set(key, copyJson(value));
    },
    delete: (key) => entries.delete(key),
    list: <T>(prefix = "") =>
      sortedEntries<T>(entries, prefix).map(([key, value]) => [key, copyJson(value) as T] as const),
    transactionSync: (closure) => {
      const before = new Map(entries);
      try {
        return closure();
      } catch (error) {
        entries = before;
        throw error;
      }
    },
  };
}

/** The part of `DurableObjectState["storage"]` the adapter calls. */
export interface DstSqlStorageHost {
  readonly sql: {
    readonly exec: (query: string, ...bindings: Array<string>) => {
      readonly toArray: () => ReadonlyArray<Record<string, unknown>>;
    };
  };
  readonly transactionSync: <T>(closure: () => T) => T;
}

/**
 * `DoStorage` over a Durable Object's own `storage`, in a `_dst_kv` table: the storage of
 * `makeTestDurableObjectState()`, or a real object's.
 */
export function makeSqlDoStorage(host: DstSqlStorageHost): DoStorage {
  const rows = (query: string, ...bindings: Array<string>) => host.sql.exec(query, ...bindings).toArray();
  rows("CREATE TABLE IF NOT EXISTS _dst_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const get = <T>(key: string): T | undefined => {
    const row = rows("SELECT value FROM _dst_kv WHERE key = ?", key)[0];
    return row === undefined ? undefined : (JSON.parse(String(row["value"])) as T);
  };
  return {
    get,
    put: (key, value) => {
      rows("INSERT OR REPLACE INTO _dst_kv (key, value) VALUES (?, ?)", key, JSON.stringify(copyJson(value)));
    },
    delete: (key) => {
      const existed = get(key) !== undefined;
      rows("DELETE FROM _dst_kv WHERE key = ?", key);
      return existed;
    },
    list: <T>(prefix = "") =>
      sortedEntries<T>(
        rows("SELECT key, value FROM _dst_kv").map(
          (row) => [String(row["key"]), JSON.parse(String(row["value"])) as unknown] as const,
        ),
        prefix,
      ),
    transactionSync: (closure) => host.transactionSync(closure),
  };
}
