import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare"
import { describe, expect, it } from "vitest"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"
import { splitSqlStatements } from "../src/testing/durable-object/sql-statements"

const DDL = `
  CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); -- first; second
  CREATE TABLE audit (note_id INTEGER, body TEXT);
  CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
    INSERT INTO audit VALUES (new.id, CASE WHEN new.body = 'a;b' THEN 'semi' ELSE 'plain' END);
  END;
  INSERT INTO notes (body) VALUES ('a;b');
`

describe("DO test harness over chord's DurableObjectSqliteDatabase", () => {
  // admits: algorithmic: a naive split(";") breaks a trigger body, a `;` in a string and a comment; nothing else holds the splitting rule.
  it("splits on statement ends only", () => {
    const statements = splitSqlStatements(DDL)
    expect(statements).toHaveLength(4)
    expect(statements[2]!.text).toMatch(/CREATE TRIGGER[\s\S]*END$/)
    expect(splitSqlStatements("INSERT INTO t VALUES (?, ?); SELECT ?").map((s) => s.placeholders)).toEqual([2, 1])
  })

  // admits: integration: the reported failure is this exact consumer; only running it proves multi-DDL, .next() and async transactions compose.
  it("runs multi-statement DDL, reads through next(), and commits or rolls back transaction()", async () => {
    const harness = makeTestDurableObjectState()
    const db = new DurableObjectSqliteDatabase(harness.state.storage)

    await db.exec(DDL)
    expect(await db.get<{ body: string }>("SELECT body FROM audit WHERE note_id = ?", 1)).toEqual({ body: "semi" })
    expect(await db.get("SELECT * FROM notes WHERE id = ?", 99)).toBeUndefined()

    await db.transaction(async (tx) => {
      await tx.run("INSERT INTO notes (body) VALUES (?)", "kept")
    })
    await expect(
      db.transaction(async (tx) => {
        await tx.run("INSERT INTO notes (body) VALUES (?)", "dropped")
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")

    const bodies = await db.all<{ body: string }>("SELECT body FROM notes ORDER BY id")
    expect(bodies.map((r) => r.body)).toEqual(["a;b", "kept"])
    expect(harness.rollbackCount()).toBe(1)
  })
})
