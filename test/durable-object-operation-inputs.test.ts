import { createHash } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { Hera, type HeraKeyedSyncTx } from "../src/index"
import { HeraOperation, type HeraOperationDefinition } from "../src/server/durable-object/index"
import { sha256Hex } from "../src/server/durable-object/operations/sha256"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
const CHUNKS = "_hera_operation_input_chunks"

const Payload = Schema.Struct({ a: Schema.String, b: Schema.String })
type Payload = typeof Payload.Type

function setup(limits: Partial<HeraOperationDefinition<Payload, string>> = {}) {
  const received: Array<Payload> = []
  class InputsDO extends Hera.TenantDurableObject.configure({ service: "inputs" }) {
    static readonly operations = {
      work: HeraOperation.define({
        payload: Payload,
        result: Schema.String,
        run: (payload: Payload) => {
          received.push(payload)
          return "done"
        },
        ...limits,
      }),
    }
  }
  const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
  const wake = (deployVersion?: string) => new InputsDO(harness.state, {}, { deployVersion, sink: () => undefined })
  const rows = (sql: string) => harness.sqliteDb.prepare(sql).all() as Array<Record<string, unknown>>
  const chunks = () => rows(`SELECT seq FROM ${CHUNKS}`).length
  return { harness, wake, rows, chunks, received }
}

type Tenant = ReturnType<ReturnType<typeof setup>["wake"]>
const enqueue = (tenant: Tenant, payload: unknown, id = "o1") =>
  Effect.runPromise(
    tenant.db.transactWithOutbox((tx: HeraKeyedSyncTx) => tx.enqueueOperation({ id, op: "work", payload }))
  )

/** A payload whose canonical JSON is `bytes` long. */
const sized = (bytes: number): Payload => ({ a: "x".repeat(bytes - '{"a":"","b":"z"}'.length), b: "z" })

describe("operation inputs", () => {
  // admits: algorithmic: a padding or carry error at a block boundary gives a wrong digest that still equals itself
  it("digests as SHA-256", () => {
    const expected = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 100_000]) {
      const bytes = new Uint8Array(length).fill(0xa5)
      expect(sha256Hex(bytes), String(length)).toBe(expected(bytes))
    }
    fc.assert(fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => sha256Hex(bytes) === expected(bytes)))
  })

  // admits: boundary-io: text cut inside a character at a chunk edge comes back changed, or a large payload stops matching itself
  it("keeps a payload inline below 2 KiB, and round-trips a larger one through its digest and chunks", async () => {
    const { chunks, received, rows, wake } = setup()
    const tenant = wake()
    await enqueue(tenant, sized(2_047), "small")
    expect(chunks()).toBe(0)
    await enqueue(tenant, sized(2_048), "edge")
    expect(chunks()).toBe(1)

    const large = { a: "€".repeat(800_000), b: "z" }
    const text = `{"a":"${large.a}","b":"z"}`
    expect(await enqueue(tenant, large)).toMatchObject({ created: true })
    expect(chunks()).toBe(4)
    expect(rows("SELECT payload_json, payload_digest FROM _hera_operations WHERE id = 'o1'")).toEqual([
      { payload_json: "", payload_digest: createHash("sha256").update(text).digest("hex") },
    ])
    expect(await enqueue(tenant, { b: large.b, a: large.a })).toMatchObject({ created: false })
    for (const other of [{ ...large, b: "y" }, sized(100)]) {
      await expect(enqueue(tenant, other)).rejects.toMatchObject({ _tag: "HeraOperationConflictError", conflict: "payload" })
    }
    await tenant.alarm()
    expect(received.at(-1)).toEqual(large)
    expect(await enqueue(tenant, large)).toMatchObject({ created: false, status: "completed" })
  })

  // admits: integration: an input is deleted while a renewal still needs it, or outlives its row
  it("keeps the input until its row goes, through a renewal and the retention window", async () => {
    let broken = true
    const { chunks, harness, wake } = setup({
      maxAttempts: 1,
      retentionMs: 1_000,
      run: (payload) => (broken ? Promise.reject(new Error("bug")) : String(payload.a.length)),
    })
    const first = wake("v1")
    await enqueue(first, sized(3_000))
    await first.alarm()
    expect(chunks()).toBe(1)
    broken = false
    const deployed = wake("v2")
    await deployed.alarm()
    expect(deployed.operations.getOperationResult("work", "o1").status).toBe("completed")
    expect(chunks()).toBe(1)
    harness.advanceClock(1_000)
    await deployed.alarm()
    expect(deployed.operations.getOperationResult("work", "o1").status).toBe("not_found")
    expect(chunks()).toBe(0)
  })

  // admits: integration: a refused insert the caller catches commits chunks no row owns
  it("leaves no chunk behind when the row insert fails inside a transaction that commits", async () => {
    const { chunks, harness, wake } = setup()
    const tenant = wake()
    await enqueue(tenant, sized(20), "seed")
    harness.sqliteDb.exec("CREATE TRIGGER refuse BEFORE INSERT ON _hera_operations BEGIN SELECT RAISE(ABORT, 'refused'); END")
    await Effect.runPromise(
      tenant.db.transactWithOutbox((tx: HeraKeyedSyncTx) =>
        tx.sync(() => {
          const exit = Effect.runSyncExit(tx.enqueueOperation({ id: "o1", op: "work", payload: sized(3_000) }))
          expect(exit._tag).toBe("Failure")
        })
      )
    )
    expect(chunks()).toBe(0)
  })

  // admits: boundary-io: a handler acts on a payload that lost a chunk
  it("fails an operation whose stored input no longer matches its digest, without running it", async () => {
    const { harness, received, wake } = setup()
    const tenant = wake()
    await enqueue(tenant, sized(3_000))
    harness.sqliteDb.exec(`DELETE FROM ${CHUNKS}`)
    await tenant.alarm()
    expect(tenant.operations.getOperationResult("work", "o1")).toEqual({
      status: "failed",
      error: expect.stringContaining("digest"),
    })
    expect(received).toEqual([])
  })

  // admits: boundary-io: schema evolution of stored state; only a wake over the earlier table shows it
  it("runs and matches a large row stored inline before the columns existed", async () => {
    const { harness, received, wake } = setup()
    const large = sized(5_000)
    await enqueue(wake(), { a: "", b: "z" }, "seed")
    harness.sqliteDb.exec(`DROP TABLE _hera_operations; DROP TABLE ${CHUNKS};
      CREATE TABLE _hera_operations (channel TEXT NOT NULL, id TEXT NOT NULL, op_name TEXT NOT NULL,
        payload_json TEXT NOT NULL, generation INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL, next_attempt_at INTEGER, result_json TEXT, last_error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (channel, id));
      INSERT INTO _hera_operations VALUES ('default', 'o1', 'work', '${JSON.stringify(large)}', 1, 0, 'pending', ${T0}, NULL, NULL, ${T0}, ${T0})`)
    const woken = wake("v1")
    expect(await enqueue(woken, large)).toMatchObject({ created: false })
    await expect(enqueue(woken, sized(5_001))).rejects.toMatchObject({ conflict: "payload" })
    await woken.alarm()
    expect(received).toEqual([large])
  })
})
