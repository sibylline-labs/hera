/**
 * One row per model request, from Gemini's `usageMetadata`, keyed by the AI Gateway's
 * `cf-aig-log-id` (the Gemini `responseId` when no gateway header is present). Keying makes the
 * write idempotent: a request whose key is already metered (a replayed response) writes nothing.
 */
export interface HeraAgentMeterRow {
  readonly logId: string
  readonly atMs: number
  readonly model: string
  readonly inputTokens: number
  readonly candidatesTokens: number
  readonly thoughtsTokens: number
  readonly cachedTokens: number
  readonly totalTokens: number
  /** The operation that issued the request; `undefined` for a row written before the column existed or outside a `Hera.agent` host. */
  readonly operationId?: string | undefined
  /** The provider's id for the response. */
  readonly responseId?: string | undefined
  /** The model the provider says answered; `model` is the id Hera requested. */
  readonly responseModel?: string | undefined
  /** Why the reply ended, in the provider's own word (`STOP`, `MAX_TOKENS`). */
  readonly finishReason?: string | undefined
  /** When the response's first chunk arrived; `atMs` is when the request settled. */
  readonly respondedAtMs?: number | undefined
}

export interface HeraAgentMeter {
  /** Writes `row` unless its `logId` is already metered; a no-op once closed. */
  readonly record: (row: HeraAgentMeterRow) => void
  readonly rows: () => ReadonlyArray<HeraAgentMeterRow>
  /** Stops writing: a stream that settles after a purge must not recreate the table (A4). */
  readonly close: () => void
}

/** The slice of `DurableObjectStorage["sql"]` the meter uses. */
export interface MeterSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> }
}

export const HERA_AGENT_METER_TABLE = "_hera_agent_meter"

const CREATE = `CREATE TABLE IF NOT EXISTS ${HERA_AGENT_METER_TABLE} (
  log_id TEXT PRIMARY KEY,
  at_ms INTEGER NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  candidates_tokens INTEGER NOT NULL,
  thoughts_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  operation_id TEXT,
  response_id TEXT,
  response_model TEXT,
  finish_reason TEXT,
  responded_at_ms INTEGER
)`

/** Nullable columns a table made by an earlier version lacks. */
const ADDED_COLUMNS = {
  operation_id: "TEXT",
  response_id: "TEXT",
  response_model: "TEXT",
  finish_reason: "TEXT",
  responded_at_ms: "INTEGER",
} as const

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0))

const optionalText = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

function addMissingColumns(sql: MeterSql): void {
  const present = new Set(sql.exec(`PRAGMA table_info(${HERA_AGENT_METER_TABLE})`).toArray().map((c) => String(c.name)))
  for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
    if (!present.has(name)) sql.exec(`ALTER TABLE ${HERA_AGENT_METER_TABLE} ADD COLUMN ${name} ${type}`)
  }
}

/** A meter over the object's SQLite. The table is created, or gains the columns it lacks, on the first write. */
function sqlite(sql: MeterSql): HeraAgentMeter {
  let created = false
  let closed = false
  const exists = () =>
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", HERA_AGENT_METER_TABLE).toArray().length > 0
  return {
    record(row) {
      if (closed) return
      if (!created) {
        sql.exec(CREATE)
        addMissingColumns(sql)
        created = true
      }
      sql.exec(
        `INSERT OR IGNORE INTO ${HERA_AGENT_METER_TABLE}
           (log_id, at_ms, model, input_tokens, candidates_tokens, thoughts_tokens, cached_tokens, total_tokens, operation_id,
            response_id, response_model, finish_reason, responded_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.logId,
        row.atMs,
        row.model,
        row.inputTokens,
        row.candidatesTokens,
        row.thoughtsTokens,
        row.cachedTokens,
        row.totalTokens,
        row.operationId ?? null,
        row.responseId ?? null,
        row.responseModel ?? null,
        row.finishReason ?? null,
        row.respondedAtMs ?? null
      )
    },
    rows() {
      if (!exists()) return []
      return sql
        .exec(`SELECT * FROM ${HERA_AGENT_METER_TABLE} ORDER BY at_ms, log_id`)
        .toArray()
        .map((r) => ({
          logId: String(r.log_id),
          atMs: num(r.at_ms),
          model: String(r.model),
          inputTokens: num(r.input_tokens),
          candidatesTokens: num(r.candidates_tokens),
          thoughtsTokens: num(r.thoughts_tokens),
          cachedTokens: num(r.cached_tokens),
          totalTokens: num(r.total_tokens),
          operationId: optionalText(r.operation_id),
          responseId: optionalText(r.response_id),
          responseModel: optionalText(r.response_model),
          finishReason: optionalText(r.finish_reason),
          respondedAtMs: typeof r.responded_at_ms === "number" ? r.responded_at_ms : undefined,
        }))
    },
    close() {
      closed = true
    },
  }
}

/** An in-memory meter, for a host with no SQLite (and for tests). */
function memory(): HeraAgentMeter {
  const byId = new Map<string, HeraAgentMeterRow>()
  let closed = false
  return {
    record(row) {
      if (!closed && !byId.has(row.logId)) byId.set(row.logId, row)
    },
    rows: () => [...byId.values()],
    close() {
      closed = true
    },
  }
}

export const HeraAgentMeter = { sqlite, memory } as const
