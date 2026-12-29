import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera } from "../src/index"

describe("rpcClient reserved member names", () => {
  // admits: boundary-io: a contract method named `call` or `then` is shadowed by the client's own members, so the binding must not compile; no runtime check can see a workerd stub's methods, and an unused `@ts-expect-error` fails the typecheck gate if the constraint is dropped.
  it("refuses a binding that declares `call` or `then`", () => {
    const callBinding = { call: async (_input: string) => ({ ok: true as const, value: 1 }) }
    const thenBinding = { then: async () => ({ ok: true as const, value: 1 }) }
    // @ts-expect-error `call` collides with the client's by-name form
    Hera.rpcClient(callBinding)
    // @ts-expect-error `then` collides with the thenable guard
    Hera.rpcClient(thenBinding)
    expect(true).toBe(true)
  })

  // admits: integration: the renamed method must stay reachable both as `client.callTool` and through the by-name `client.call("callTool")` the reservation protects.
  it("accepts the renamed method and still reaches it by name", async () => {
    const binding = { callTool: async (n: number) => ({ ok: true as const, value: n + 1 }) }
    const client = Hera.rpcClient(binding)
    expect(await Effect.runPromise(client.callTool(1))).toBe(2)
    expect(await Effect.runPromise(client.call("callTool", 2))).toBe(3)
  })
})
