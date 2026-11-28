import { describe, expect, it } from "vitest"
import { normalizeSqlShape, SQL_SHAPE_MAX } from "../src/server/durable-object/index"

describe("normalizeSqlShape", () => {
  // admits: algorithmic: a scanner state that leaks a literal (escaped quote, blob, unclosed quote,
  // literal in a comment) or eats an identifier digit is a runtime branch no type or lint sees.
  it("replaces every literal kind with ? and keeps identifiers, placeholders and keywords", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["SELECT * FROM t WHERE a = 'secret_abc' AND b = 42", "SELECT * FROM t WHERE a = ? AND b = ?"],
      ["SELECT 'it''s ok', \"pw \"\"x\"\"\" FROM t", "SELECT ?, ? FROM t"],
      ["INSERT INTO t1 (col_2) VALUES (X'DEADBEEF', -3.5e-2, 0x1F, .5)", "INSERT INTO t1 (col_2) VALUES (?, -?, ?, ?)"],
      ["SELECT a -- 4111111111111111 'card'\nFROM t /* jane@example.com */ WHERE id = ?1 AND n = :name", "SELECT a FROM t WHERE id = ? AND n = :name"],
      ["SELECT x FROM t WHERE y = 'unterminated secret", "SELECT x FROM t WHERE y = ?"],
      ["SELECT x FROM t /* unclosed 123", "SELECT x FROM t"],
      ["  SELECT\n\t a,\n b   FROM   t2  ", "SELECT a, b FROM t2"],
    ]
    for (const [sql, shape] of cases) {
      expect(normalizeSqlShape(sql), sql).toBe(shape)
    }
    expect(normalizeSqlShape(`SELECT ${"a, ".repeat(400)}b FROM t`)).toHaveLength(SQL_SHAPE_MAX)
  })
})
