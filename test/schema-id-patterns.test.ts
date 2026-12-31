import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import * as hera from "../src/index"

// Every schema the root barrel exports must survive the document builder with each of its patterns.
const exported = Object.entries(hera as Record<string, unknown>).filter(
  (entry): entry is [string, Schema.Top] => Schema.isSchema(entry[1]),
)
const branded = exported.filter(([, s]) => "brandName" in s && "pattern" in s) as unknown as ReadonlyArray<
  [string, Schema.Top & { readonly pattern: RegExp }]
>

const documentOf = (schema: Schema.Top) =>
  hera.HeraOpenApi.document({
    info: { title: "ids", version: "1.0.0" },
    operations: [{ operationId: "get", method: "GET", path: "/v1/ids", responses: { "200": { description: "ok", schema: Schema.Struct({ value: schema }) } } }],
  })

describe("HeraOpenApi.document over Hera's own schemas", () => {
  // admits: integration: an empty enumeration of the barrel would pass the cases below vacuously
  it("finds the branded ids", () => {
    expect(branded.map(([name]) => name)).toEqual(expect.arrayContaining(["Ulid", "OrgId", "MemberId", "Srn", "KeyName"]))
  })

  // admits: integration: an exported id whose pattern the real document builder refuses or drops
  it.each(branded)("renders %s with its pattern", (_name, schema) => {
    expect(JSON.stringify(documentOf(schema))).toContain(`"pattern":${JSON.stringify(schema.pattern.source)}`)
  })

  // admits: integration: any exported schema (HAL, errors) the real document builder refuses
  it.each(exported)("accepts the exported schema %s", (_name, schema) => {
    expect(() => documentOf(schema)).not.toThrow()
  })
})
