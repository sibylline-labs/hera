import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Hera } from "../src/index"
import { extractHeadersRecord, extractPathParams } from "../src/server/routes/headers"
import { makeTestTenantCtx, SAMPLE_IDS } from "../src/testing/index"

const Query = Schema.Struct({ state: Schema.optionalKey(Schema.String) })

function get(search: string): Request {
  return new Request(`https://api.example.com/asks${search}`, {
    method: "GET",
    headers: { "x-request-id": SAMPLE_IDS.requestId },
  })
}

const handler = ({ query }: { readonly query: unknown }) =>
  Effect.succeed({ query })

describe("route boundary query: strictQuery", () => {
  const Strict = Hera.publicRoute({
    name: "Asks.list",
    method: "GET",
    path: "/asks",
    strictQuery: true,
    query: Query,
    handler,
  })
  const Lenient = Hera.publicRoute({
    name: "Asks.listLenient",
    method: "GET",
    path: "/asks",
    query: Query,
    handler,
  })
  const NoQuery = Hera.publicRoute({
    name: "Asks.none",
    method: "GET",
    path: "/asks",
    strictQuery: true,
    handler,
  })

  // admits: a strict route stripping an undeclared key; runtime-only
  it("refuses an undeclared parameter with 400 invalid_query and echoes neither key nor value", async () => {
    const res = await Strict.handle(get("?bogus=SECRETVALUE"))
    expect(res.status).toBe(400)
    expect(res.headers.get("content-type")).toContain("application/problem+json")
    const text = await res.text()
    expect(JSON.parse(text).code).toBe("invalid_query")
    expect(text).not.toContain("SECRETVALUE")
    expect(text).not.toContain("bogus")
  })

  // admits: boundary-io: a parsed key named __proto__ set the record's prototype, so a strict route
  // never saw it, and a repeated one lent the record an array's length.
  it("refuses __proto__ like any other undeclared parameter, and never inherits from it", async () => {
    const Length = Hera.publicRoute({
      name: "Asks.length",
      method: "GET",
      path: "/asks",
      query: Schema.Struct({ length: Schema.optionalKey(Schema.Unknown) }),
      handler,
    })
    for (const search of ["?__proto__=x", "?__proto__=x&__proto__=y"]) {
      for (const route of [Strict, NoQuery]) {
        const res = await route.handle(get(search))
        expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([400, "invalid_query"])
      }
      const res = await Length.handle(get(search))
      expect(((await res.json()) as { data: unknown }).data).toEqual({ query: {} })
    }
  })

  // admits: boundary-io: a header or path parameter named __proto__ vanished from the record a route decodes.
  it("keeps a __proto__ header and path parameter as data", () => {
    const headers = extractHeadersRecord(new Headers([["__proto__", "h"]]))
    const params = extractPathParams("/asks/:__proto__", "/asks/p")
    expect([Object.entries(headers), Object.entries(params)]).toEqual([[["__proto__", "h"]], [["__proto__", "p"]]])
  })

  // admits: strict mode breaking declared keys; runtime-only
  it("still decodes declared parameters", async () => {
    const res = await Strict.handle(get("?state=open"))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { data: unknown }).data).toEqual({
      query: { state: "open" },
    })
  })

  // admits: opt-in leaking into routes that did not ask; runtime-only
  it("strips undeclared parameters on a route that does not opt in", async () => {
    const res = await Lenient.handle(get("?bogus=1&state=open"))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { data: unknown }).data).toEqual({
      query: { state: "open" },
    })
  })

  // admits: an empty-struct strict decode admitting keys; runtime-only
  it("refuses any parameter on a strict route with no query schema, and accepts none", async () => {
    expect((await NoQuery.handle(get("?x=1"))).status).toBe(400)
    expect((await NoQuery.handle(get(""))).status).toBe(200)
  })

  // admits: authedRoute missing the option; both builders take it
  it("applies to authedRoute", async () => {
    const Authed = Hera.authedRoute({
      name: "Asks.authed",
      method: "GET",
      path: "/asks",
      strictQuery: true,
      query: Query,
      handler,
    })
    const res = await Authed.handle(get("?bogus=1"), {
      tenant: makeTestTenantCtx(),
    })
    expect(res.status).toBe(400)
  })
})
