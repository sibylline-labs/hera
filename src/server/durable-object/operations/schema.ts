export const DEFAULT_OPERATION_CHANNEL = "default"
export const DEFAULT_OPERATION_ATTEMPT_TIMEOUT_MS = 60_000
export const DEFAULT_OPERATION_MAX_ATTEMPTS = 20

/** The operations, the steps their pending ones finished, and the object's generation odometer. */
export const HERA_OPERATIONS_DDL = [
  `CREATE TABLE IF NOT EXISTS _hera_operations (
    channel TEXT NOT NULL,
    id TEXT NOT NULL,
    op_name TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    generation INTEGER NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
    next_attempt_at INTEGER,
    result_json TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (channel, id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hera_operations_due ON _hera_operations (next_attempt_at) WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS idx_hera_operations_settled ON _hera_operations (channel, updated_at) WHERE status <> 'pending'`,
  `CREATE TABLE IF NOT EXISTS _hera_operation_memos (
    channel TEXT NOT NULL,
    op_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    step_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (channel, op_id, generation, step_key)
  )`,
  `CREATE TABLE IF NOT EXISTS _hera_operations_seq (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    seq INTEGER NOT NULL
  )`,
] as const
