import { inspect } from "node:util"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import { describe, expect, it } from "vitest"
import { logfireQuery as fromCore } from "../src/core/index.js"
import { type HeraLogfireQueryOptions, logfireQuery } from "../src/core/http/index.js"
import { HeraError, HeraHttp } from "../src/index.js"

const KEY = "read-key-sentinel"
const SQL = "SELECT 'sql-sentinel'"
const BODY = "body-sentinel"

const run = (
  respond: (url: string, init: RequestInit) => Response,
  options: Partial<HeraLogfireQueryOptions> = {}
) =>
  Effect.runPromise(
    Effect.result(
      logfireQuery({
        base: "https://logfire.test",
        token: Redacted.make(KEY),
        sql: SQL,
        minTimestamp: new Date("2026-01-01T00:00:00Z"),
        fetch: async (url, init) => respond(String(url), init ?? {}),
        ...options,
      })
    )
  )

const reply = (columns: unknown) => () => new Response(JSON.stringify({ columns }))

describe("logfireQuery", () => {
  // admits: boundary-io: the query string is built, and the column-major wire shape parsed, at a network boundary.
  it("sends the query and pivots columns into rows", async () => {
    let sent: { url: string; init: RequestInit } | undefined
    const result = await run(
      (url, init) => {
        sent = { url, init }
        return reply([
          { name: "a", datatype: "Int64", values: [1, 2] },
          { name: "b", values: ["x", null] },
        ])()
      },
      { base: "https://logfire.test/api/?stale=1", limit: 5, maxTimestamp: new Date("2026-01-02T00:00:00Z") }
    )
    expect(Result.getOrThrow(result)).toEqual([{ a: 1, b: "x" }, { a: 2, b: null }])
    const url = new URL(sent!.url)
    expect(url.origin + url.pathname).toBe("https://logfire.test/api/v1/query")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sql: SQL,
      min_timestamp: "2026-01-01T00:00:00.000Z",
      max_timestamp: "2026-01-02T00:00:00.000Z",
      limit: "5",
    })
    expect(new Headers(sent!.init.headers).get("authorization")).toBe(`Bearer ${KEY}`)
    expect(sent!.init.redirect).toBe("manual")
    for (const query of [fromCore, HeraHttp.logfireQuery]) expect(query).toBe(logfireQuery)
  })

  // admits: algorithmic: no columns, and columns that cannot be zipped into rows without padding or loss.
  it("answers no rows for no columns and refuses columns it cannot zip", async () => {
    expect(Result.getOrThrow(await run(reply([])))).toEqual([])
    for (const columns of [
      [{ name: "a", values: [1] }, { name: "b", values: [] }],
      [{ name: "a", values: [1] }, { name: "a", values: [2] }],
    ]) {
      expect(Result.isFailure(await run(reply(columns)))).toBe(true)
    }
  })

  // admits: boundary-io: transport, status, decode, date and header failures each hold a secret in their own cause.
  it.each<[string, (url: string) => Response, Partial<HeraLogfireQueryOptions>]>([
    ["a transport error", (url) => { throw new Error(`${url} ${KEY} ${BODY}`) }, {}],
    ["a non-2xx", () => new Response(BODY, { status: 400 }), {}],
    ["a 429", () => new Response(BODY, { status: 429 }), {}],
    ["another shape", () => new Response(JSON.stringify({ columns: BODY })), {}],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://other.test" } }), {}],
    ["an oversized reply", reply([{ name: "a", values: [BODY] }]), { maxBytes: 8 }],
    ["an invalid date", reply([]), { minTimestamp: new Date("nope") }],
    ["an illegal key", reply([]), { token: Redacted.make(`${KEY}\nx`) }],
  ])("fails %s as one HeraError without the key, SQL or body", async (_, respond, options) => {
    const result = await run(respond, options)
    if (!Result.isFailure(result)) throw new Error("expected a failure")
    const error = result.failure
    expect(error).toBeInstanceOf(HeraError)
    expect(error.code).toBe("upstream_error")
    const seen = `${inspect(error, { depth: 10 })} ${JSON.stringify(error)}`
    for (const secret of [KEY, "sql-sentinel", BODY]) expect(seen).not.toContain(secret)
  })

  // admits: boundary-io: the key must not leave in cleartext for another host.
  it("sends nothing to a base a bearer may not go to", async () => {
    let calls = 0
    for (const base of ["http://logfire.test", "", "ftp://logfire.test"]) {
      const result = await run(() => (calls++, new Response("{}")), { base })
      expect(Result.isFailure(result)).toBe(true)
    }
    expect(calls).toBe(0)
  })
})
