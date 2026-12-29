import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, HeraError } from "../src/index"

const RAW = "hunter2value"

/** What a caller receives for one error's `fields`, over Worker RPC and as problem+json. */
async function render(fields: Readonly<Record<string, unknown>>) {
  const fail = () => Effect.fail(HeraError.notFound("Not found", { fields }))
  const rpc = structuredClone(await Hera.rpcMethod({ name: "Relay.refuse", service: "relay", handler: fail })())
  const response = await Hera.publicRoute({ method: "GET", path: "/refuse", handler: fail }).handle(
    new Request("https://relay.test/refuse")
  )
  const body = (await response.json()) as Record<string, unknown>
  return { rpc: rpc.ok ? undefined : rpc.fields, http: body.fields, spread: body.detail_field }
}

describe("error fields below the top level", () => {
  // admits: integration: rpcMethod and a route render an error's fields past the top-level name rule; the names are runtime strings in unknown values, so no type says which are secret.
  it("masks a secret-named member in the RPC envelope and the problem+json body", async () => {
    const secret = () => ({ apiKey: RAW, region: "eu", key: "ENG", keys: ["a"], message: "kept" })
    const masked = { apiKey: "[REDACTED]", region: "eu", key: "ENG", keys: ["a"], message: "kept" }

    const plain = await render({ detail_field: { deep: secret() }, list: [[secret()], 2] })
    const expected = { detail_field: { deep: masked }, list: [[masked], 2] }
    expect(plain).toEqual({ rpc: expected, http: expected, spread: expected.detail_field })

    // JSON has no Map or Set, so problem+json renders both as {}.
    const collections = await render({
      map: new Map<unknown, unknown>([["authToken", RAW], ["key", "ENG"], ["cfg", secret()], [secret(), 1]]),
      set: new Set([secret()]),
    })
    expect(collections.rpc).toEqual({
      map: new Map<unknown, unknown>([["authToken", "[REDACTED]"], ["key", "ENG"], ["cfg", masked], [masked, 1]]),
      set: new Set([masked]),
    })
    expect(collections.http).toEqual({ map: {}, set: {} })

    // An Error that holds a secret is dropped, not flattened into a record that RPC would then carry.
    const failure = Object.assign(new Error("upstream"), { apiKey: RAW })
    const nested = await render({ detail_field: { failure, region: "eu" } })
    expect(nested).toEqual({
      rpc: { detail_field: { region: "eu" } },
      http: { detail_field: { region: "eu" } },
      spread: { region: "eu" },
    })
  })

  // admits: algorithmic: a walk with no memory of what it visited never returns on a cycle.
  it("terminates on a cyclic value and keeps the cycle", async () => {
    const node: Record<string, unknown> = { password: RAW, members: [] as Array<unknown> }
    ;(node.members as Array<unknown>).push(node, new Map([["self", node]]))
    const { fields } = HeraError.notFound("Not found", { fields: { node } })

    const copy = fields?.node as { password: string; members: [unknown, Map<string, unknown>] }
    expect(copy.password).toBe("[REDACTED]")
    expect(copy.members[0]).toBe(copy)
    expect(copy.members[1].get("self")).toBe(copy)
    expect(node.password).toBe(RAW)
  })

  // admits: algorithmic: copying every nested value would drop its own toJSON and change what problem+json shows for a URL or a Date.
  it("returns a value that holds no secret name as the same object, beside one that does", () => {
    const clean = {
      url: new URL("https://relay.test/a"),
      at: new Date(0),
      issues: [{ message: "m", cause: "c" }],
      get total() { return 3 },
    }
    const fields = HeraError.notFound("Not found", { fields: { clean, mixed: { clean, token: RAW } } }).fields
    expect(fields?.clean).toBe(clean)
    expect((fields?.mixed as { clean: unknown }).clean).toBe(clean)
  })
})
