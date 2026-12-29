import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, type HeraMigration, type HeraTenantDurableObjectOptions, type LogEntry } from "../src/index"
import { HeraTest } from "../src/testing/durable-object/index"
import { HeraTest as SqlCostOnly } from "../src/testing/sql-cost/index"

const MIGRATIONS: ReadonlyArray<HeraMigration> = [
  { version: 1, name: "001_items", sql: "CREATE TABLE items (id TEXT PRIMARY KEY, note TEXT)" },
]

class ItemsDO extends Hera.TenantDurableObject.configure({ service: "items", migrations: MIGRATIONS }) {}

const HOT = "hera.sql_hot_query"
// Assembled at run time so no source line holds a whole scanner-shaped token.
const SECRET_PARAM = ["sk", "live", "PARAMVALUE123"].join("_")
const SECRET_LITERAL = ["sk", "live", "LITERALVALUE456"].join("_")
const EMAIL = "jane.doe@example.com"
const CARD = "4111111111111111"
const LOG_ENVELOPE = new Set(["timestamp", "level", "service", "msg", "request_id", "org_id", "actor_id", "span", "actor_kind", "trace_id", "span_id", "orgId"])

/** Inserts `count` rows in one statement, the note bound as a parameter. */
const insertRows = (count: number, prefix: string) =>
  `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) INSERT INTO items (id, note) SELECT '${prefix}' || i, ? FROM n`

function makeItems(options?: HeraTenantDurableObjectOptions) {
  const lines: Array<string> = []
  const entries: Array<LogEntry> = []
  const harness = HeraTest.tenantDoHarness(ItemsDO, {
    ...options,
    sink: (line, entry) => {
      lines.push(line)
      entries.push(entry)
    },
  })
  const hot = () => entries.filter((entry) => entry.msg === HOT)
  // hera-allow: raw-effect-run
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSyncExit(effect)
  return { db: harness.instance.db, lines, hot, run }
}

describe("hera.sql_hot_query", () => {
  // admits: integration: the Tier-0 promise is about the emitted line (logger + meter + db client end
  // to end), not a unit's return; a param or literal reaching the logger is a runtime flow.
  it("writes one warn line per hot exec and query with exactly the four fields and no literal or param", () => {
    const items = makeItems()
    items.run(items.db.exec(insertRows(300, SECRET_LITERAL), [SECRET_PARAM]))
    const rows = items.run(
      items.db.query(`SELECT id, note FROM items WHERE note = ? OR id = '${EMAIL}' OR ${CARD} > 0`, [SECRET_PARAM])
    )
    expect(rows._tag).toBe("Success")

    const hot = items.hot()
    expect(hot).toHaveLength(2)
    expect(hot.map((entry) => [entry.level, entry.op, entry.rows_written, entry.rows_read])).toEqual([
      ["warn", "exec", 300, 0],
      ["warn", "query", 0, 300],
    ])
    for (const entry of hot) {
      expect(entry.event).toBe(entry.msg)
      expect(Object.keys(entry).filter((key) => !LOG_ENVELOPE.has(key)).sort()).toEqual(["event", "op", "rows_read", "rows_written", "sql_shape"])
    }
    expect(hot[1]!.sql_shape).toBe("SELECT id, note FROM items WHERE note = ? OR id = ? OR ? > ?")
    const written = items.lines.join("\n")
    for (const leak of [SECRET_PARAM, SECRET_LITERAL, EMAIL, CARD]) {
      expect(written).not.toContain(leak)
    }
  })

  // admits: integration: silence is the steady-state cost contract; a misplaced >= or a frame that
  // always logs passes every type.
  it("writes nothing for statements and transactions under both thresholds", () => {
    const items = makeItems()
    items.run(items.db.exec(insertRows(49, "a"), ["n"]))
    items.run(items.db.query("SELECT * FROM items"))
    items.run(items.db.transactSync((tx) => tx.exec(insertRows(10, "b"), ["n"])))
    expect(items.hot()).toEqual([])
  })

  // admits: integration: the frame tally crosses transactionSync and the rollback signal in
  // runTransactionFrame; a stranded frame would swallow later statements' counts.
  it("totals a transaction's statements, nested ones included, on commit and on rollback", () => {
    const sqlCost = HeraTest.sqlCost()
    const items = makeItems({ sqlCost: sqlCost.options })
    items.run(
      items.db.transactSync((tx) =>
        tx.gen(function* () {
          for (let k = 0; k < 4; k += 1) yield* tx.exec(insertRows(10, `c${k}_`), ["n"])
          yield* items.db.transactSync((inner) => inner.exec(insertRows(15, "big_"), ["n"]))
        })
      )
    )
    const committed = items.hot()
    expect(committed.map((entry) => [entry.op, entry.rows_written, entry.sql_shape])).toEqual([
      ["transactSync", 55, expect.stringContaining("INSERT INTO items (id, note) SELECT ? || i, ? FROM n")],
    ])
    expect(sqlCost.samples().filter((sample) => sample.kind === "frame").map((sample) => sample.rowsWritten)).toEqual([15, 55])

    const failed = items.run(
      items.db.transactWithOutbox((tx) =>
        tx.gen(function* () {
          yield* tx.exec(insertRows(30, "r1_"), ["n"])
          yield* tx.exec(insertRows(30, "r2_"), ["n"])
          return yield* tx.fail("boom")
        })
      )
    )
    expect(failed._tag).toBe("Failure")
    expect(items.hot().slice(1).map((entry) => [entry.op, entry.rows_written])).toEqual([["transactWithOutbox", 60]])

    sqlCost.reset()
    items.run(items.db.exec(insertRows(60, "after_"), ["n"]))
    expect(sqlCost.samples().map((sample) => [sample.kind, sample.op, sample.hot])).toEqual([["statement", "exec", true]])
  })

  // admits: algorithmic: per-field threshold fallback branches (getter, throwing getter, invalid field).
  it("reads thresholds from a getter on every sample and falls back per field", () => {
    let limits: { rowsRead?: number; rowsWritten?: number } = { rowsWritten: 5 }
    let fail = false
    const items = makeItems({
      sqlCost: {
        thresholds: () => {
          if (fail) throw new Error("dial unavailable")
          return limits
        },
      },
    })
    items.run(items.db.exec(insertRows(5, "g"), ["n"]))
    expect(items.hot()).toHaveLength(1)
    limits = { rowsWritten: Number.NaN, rowsRead: 3 }
    items.run(items.db.exec(insertRows(10, "h"), ["n"]))
    items.run(items.db.query("SELECT id FROM items LIMIT 3"))
    expect(items.hot().map((entry) => entry.op)).toEqual(["exec", "query"])
    fail = true
    items.run(items.db.exec(insertRows(49, "i"), ["n"]))
    items.run(items.db.exec(insertRows(50, "j"), ["n"]))
    expect(items.hot().map((entry) => entry.rows_written)).toEqual([5, 0, 50])
  })
})

describe("HeraTest.sqlCost", () => {
  // admits: integration: the collector is the consumer budget seam; it must see the samples the
  // meter makes through the in-memory DO harness, and totals must not count a frame twice.
  it("records per-call samples and statement totals through the DO harness, and reset clears them", () => {
    const sqlCost = HeraTest.sqlCost()
    const items = makeItems({ sqlCost: sqlCost.options })
    items.run(items.db.transactSync((tx) => tx.exec(insertRows(3, "k"), ["n"])))
    items.run(items.db.query("SELECT id FROM items"))

    expect(sqlCost.statements().map((sample) => [sample.op, sample.rowsRead, sample.rowsWritten, sample.hot])).toEqual([
      ["exec", 0, 3, false],
      ["query", 3, 0, false],
    ])
    expect(sqlCost.samples().map((sample) => sample.kind)).toEqual(["statement", "frame", "statement"])
    expect(sqlCost.totals()).toEqual({ rowsRead: 3, rowsWritten: 3 })
    sqlCost.reset()
    expect(sqlCost.samples()).toEqual([])
    expect(sqlCost.totals()).toEqual({ rowsRead: 0, rowsWritten: 0 })
  })
})

describe("testing/sql-cost subpath", () => {
  // admits: integration: the workerd-safe subpath's collector must feed a real DO's sqlCost the same samples as the DO barrel's
  it("collects samples through its own HeraTest.sqlCost", () => {
    const sqlCost = SqlCostOnly.sqlCost()
    const items = makeItems({ sqlCost: sqlCost.options })
    items.run(items.db.exec("INSERT INTO items (id, note) VALUES (?, ?)", ["a", "x"]))
    expect(sqlCost.totals()).toEqual({ rowsRead: 0, rowsWritten: 1 })
    expect(SqlCostOnly.makeTestSqlCost).toBe(HeraTest.makeTestSqlCost)
  })
})
