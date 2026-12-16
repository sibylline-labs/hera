import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { readDoorDescriptors } from "@sibylline-labs/pragma/static"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera } from "../src/index"

// The doors below are real, type-checked Hera calls; the static-reader test reads this very file.
export const webhookGithub = Hera.defineEntrypoint({
  door: "webhook-github",
  exposure: "webhook",
  auth: [{ kind: "delegated", verified_by: "ingest-github" }],
  principals: ["vendor"],
})

const health = Hera.publicRoute({
  name: "Health.get",
  method: "GET",
  path: "/health",
  service: "door-test",
  handler: () => Effect.succeed({ ok: true }),
})

const api = Hera.router([health], {
  prefix: "/v1",
  door: Hera.defineEntrypoint({
    door: "api",
    exposure: "public",
    auth: [{ kind: "bearer", gate: "srn:contract:api/object/token" }],
    principals: ["user", "admin"],
    impact_floor: "U1",
  }),
})

const gateway = Hera.prefixRouter([{ prefix: "/v1/graph", binding: "GRAPH", access: { GET: "read" } }], {
  door: Hera.defineEntrypoint({
    door: "gateway",
    auth: [{ kind: "session-cookie" }],
    principals: ["user"],
    calls: ["srn:service:graph"],
  }),
})

describe("door descriptors", () => {
  // admits: integration: a module const, a router door and a prefix-router door written with Hera are read by pragma's static reader with no pragma comments
  it("emits door descriptors pragma reads statically", () => {
    const self = fileURLToPath(import.meta.url)
    const read = readDoorDescriptors(readFileSync(self, "utf8"), "test/door-descriptor.test.ts")
    expect(read.errors).toEqual([])
    expect(read.doors.map((d) => [d.door, d.exposure, d.auth, d.principals, d.impact_floor, d.calls])).toEqual([
      ["webhook-github", "webhook", [{ kind: "delegated", verified_by: "srn:service:ingest-github" }], ["vendor"], undefined, undefined],
      ["api", "public", [{ kind: "bearer", gate: "srn:contract:api/object/token" }], ["user", "admin"], "U1", undefined],
      ["gateway", undefined, [{ kind: "session-cookie" }], ["user"], undefined, ["srn:service:graph"]],
    ])
  })

  // admits: integration: the routers carry the declared door at run time and the descriptor cannot be mutated after declaration
  it("carries the door on both routers and freezes it", async () => {
    expect(api.door?.door).toBe("api")
    expect(gateway.door?.calls).toEqual(["srn:service:graph"])
    expect(Hera.router([health]).door).toBeUndefined()
    expect(Hera.prefixRouter([]).door).toBeUndefined()
    expect(Object.isFrozen(webhookGithub)).toBe(true)
    expect(Object.isFrozen(webhookGithub.auth)).toBe(true)
    expect(Object.isFrozen(webhookGithub.auth[0])).toBe(true)
    expect(Object.isFrozen(webhookGithub.principals)).toBe(true)
    const response = await api(new Request("https://x.test/v1/health"))
    expect(response.status).toBe(200)
  })
})
