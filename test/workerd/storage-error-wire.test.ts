import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"
import { bundleWorkerFixtures } from "./bundle"

/** What a statement workerd's own SQLite refuses may say to a caller, over HTTP and over RPC. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-storage-error")

let mf: Miniflare | undefined

beforeAll(async () => {
  bundleWorkerFixtures(["storage-error-worker.ts"], outDir)
  mf = new Miniflare({
    name: "ledger",
    modules: true,
    scriptPath: join(outDir, "storage-error-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { LEDGER: { className: "Ledger", useSQLite: true } },
    serviceBindings: { RAW: { name: "ledger", entrypoint: "RawEntrypoint" } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

/** What SQLite wrote; the public message is Hera's own and says "SQLite" itself. */
const SQLITE_TEXT = /constraint|seen|member_id|jti/i

// admits: boundary-io: a refused statement naming its table and columns in a public reply; only workerd's SQLite writes that text
test("a refused statement answers 500 with no SQLite text, and its text stays on the object's log line", async () => {
  const http = await mf!.dispatchFetch("http://ledger/spend", { method: "POST" })
  const body = await http.text()
  expect(http.status, body).toBe(500)
  expect(body).not.toMatch(SQLITE_TEXT)
  expect(JSON.parse(body)).toMatchObject({ code: "internal_error", fields: { operation: "exec" } })

  const rpc = await (await mf!.dispatchFetch("http://ledger/rpc")).text()
  expect(rpc).not.toMatch(SQLITE_TEXT)
  expect(JSON.parse(rpc)).toMatchObject({ ok: false, status: 500, code: "internal_error", fields: { operation: "exec" } })

  const lines = await (await mf!.dispatchFetch("http://ledger/lines")).text()
  expect(lines).toContain("UNIQUE constraint failed: seen.member_id, seen.jti")
})

// admits: boundary-io: caught error or upstream text in a raw method's rejection; only workerd picks the properties its caller reads
test("an error from a raw method reaches its caller without what it keeps in process", async () => {
  const text = await (await mf!.dispatchFetch("http://ledger/raw")).text()
  expect(text).not.toMatch(SQLITE_TEXT)
  expect(text).not.toContain("held in process")
  const made = {
    cause: expect.objectContaining({ _tag: "HeraError", code: "internal_error", message: "Import failed" }),
    defined: expect.objectContaining({ _tag: "ImportFailedError", step: "parse" }),
    http: expect.objectContaining({ _tag: "HeraHttpError", reason: "HttpStatusError", status: 502 }),
    limited: expect.objectContaining({ _tag: "RateLimitedError", retryAfterSeconds: 7 }),
  }
  const raw = JSON.parse(text)
  expect(raw).toEqual({
    sql: expect.objectContaining({ _tag: "HeraSqlError", operation: "exec" }),
    object: made,
    entrypoint: made,
  })
  for (const error of [raw.sql, raw.object.defined, raw.entrypoint.defined]) expect(error).not.toHaveProperty("reason")
  for (const error of [raw.sql, ...Object.values(raw.object), ...Object.values(raw.entrypoint)]) {
    for (const key of ["cause", "body", "graphqlErrors"]) expect(error).not.toHaveProperty(key)
  }

  // The object that made them still reads each.
  const reason = expect.stringContaining("UNIQUE constraint failed")
  expect(await (await mf!.dispatchFetch("http://ledger/held")).json()).toEqual({
    sql: [reason, { reason }],
    cause: "Error: held in process",
    defined: ["held in process", "Error: held in process", { reason: "held in process" }],
    http: ["held in process", [{ message: "held in process" }], "Error: held in process"],
    limited: "held in process",
  })
})
