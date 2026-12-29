/** The pending states, one row per `(channel, key)`, and the object's version odometer. */
export const HERA_STATE_OUTBOX_DDL = [
  `CREATE TABLE IF NOT EXISTS _hera_state_outbox (
    channel TEXT NOT NULL,
    key TEXT NOT NULL,
    version INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    request_id TEXT,
    traceparent TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (channel, key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hera_state_outbox_due ON _hera_state_outbox (next_attempt_at, version)`,
  `CREATE TABLE IF NOT EXISTS _hera_state_outbox_seq (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    seq INTEGER NOT NULL
  )`,
] as const
