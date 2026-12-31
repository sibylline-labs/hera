/**
 * One SQL query against Logfire's `GET /v1/query`, answered as rows.
 *
 * Invariants:
 *  - The key goes only to `base`, which has no default and must pass `bearerOrigin`; a redirect is
 *    refused.
 *  - Every failure, a defect included, is one `upstream_error` `HeraError` with no cause: the
 *    transport's own errors hold the URL (and so the SQL), the reply body and at times a header value.
 */
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { HeraError } from "../errors/index.js"
import { bearerOrigin } from "./bearer-origin.js"
import { request } from "./client.js"

const DEFAULT_LOGFIRE_QUERY_MAX_BYTES = 2_000_000

export interface HeraLogfireQueryOptions {
  /** Logfire API base of the key's region, such as `https://logfire-us.pydantic.dev`. */
  readonly base: string
  /** A read key for one Logfire project. */
  readonly token: Redacted.Redacted<string>
  /** Sent as written: escape any value you put in it. It travels in the query string. */
  readonly sql: string
  /** Lower time bound of the scan. */
  readonly minTimestamp: Date
  readonly maxTimestamp?: Date | undefined
  /** Most rows to answer. Logfire applies its own default when this is absent. */
  readonly limit?: number | undefined
  readonly timeoutMs?: number | undefined
  /** Largest reply in bytes (default 2,000,000). A longer one fails; it is never cut. */
  readonly maxBytes?: number | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
}

export type HeraLogfireRow = Record<string, unknown>

const Reply = Schema.Struct({
  columns: Schema.Array(
    Schema.Struct({ name: Schema.String, values: Schema.Array(Schema.Unknown) })
  ),
})

const failed = (): HeraError =>
  HeraError.badGateway("Logfire query failed", { code: "upstream_error" })

/** The rows, or `undefined` for columns of unequal length or with a repeated name. */
function pivot(columns: typeof Reply.Type["columns"]): Array<HeraLogfireRow> | undefined {
  const count = columns[0]?.values.length ?? 0
  const names = new Set(columns.map((column) => column.name))
  if (names.size !== columns.length || columns.some((column) => column.values.length !== count)) {
    return undefined
  }
  return Array.from({ length: count }, (_, row) =>
    Object.fromEntries(columns.map((column) => [column.name, column.values[row]]))
  )
}

function queryUrl(options: HeraLogfireQueryOptions): string | undefined {
  const origin = bearerOrigin(options.base)
  if (Result.isFailure(origin)) return undefined
  const url = origin.success
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/query`
  url.hash = ""
  const query = new URLSearchParams({
    sql: options.sql,
    min_timestamp: options.minTimestamp.toISOString(),
  })
  if (options.maxTimestamp !== undefined) {
    query.set("max_timestamp", options.maxTimestamp.toISOString())
  }
  if (options.limit !== undefined) query.set("limit", String(options.limit))
  url.search = query.toString()
  return url.href
}

/** Runs `sql` once, with no retry, and answers its rows. */
export function logfireQuery(
  options: HeraLogfireQueryOptions
): Effect.Effect<Array<HeraLogfireRow>, HeraError> {
  // Suspended so a throw from an invalid date or header value is caught below, not at the call.
  return Effect.suspend(() => {
    const url = queryUrl(options)
    if (url === undefined) return Effect.fail(failed())
    return request({
      url,
      method: "GET",
      headers: {
        authorization: `Bearer ${Redacted.value(options.token)}`,
        accept: "application/json",
      },
      schema: Reply,
      redirect: "manual",
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes ?? DEFAULT_LOGFIRE_QUERY_MAX_BYTES,
      fetch: options.fetch,
    }).pipe(Effect.mapError(failed))
  }).pipe(
    Effect.flatMap(({ data }) => {
      const rows = pivot(data.columns)
      return rows === undefined ? Effect.fail(failed()) : Effect.succeed(rows)
    }),
    Effect.catchDefect(() => Effect.fail(failed()))
  )
}
