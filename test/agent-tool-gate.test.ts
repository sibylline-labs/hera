import { DatabaseSync } from "node:sqlite"
import type { HookApi, ToolHookCall } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { createHeraLogger } from "../src/core/logger/index.js"
import { composeCapabilities } from "../src/server/agent/capability/compose.js"
import type { HeraAgentCapability, HeraAgentPlanCall, HeraAgentToolPlan } from "../src/server/agent/capability/types.js"
import type { MeterSql } from "../src/server/agent/egress/meter.js"
import { planLedger } from "../src/server/agent/host/plan-ledger.js"
import { makeToolGate } from "../src/server/agent/host/tool-gate.js"
import { agentTool } from "../src/server/agent/tool/agent-tool.js"

function sqliteOf(db: DatabaseSync): MeterSql {
  return {
    exec: (query, ...bindings) => {
      const rows = db.prepare(query).all(...(bindings as never[])) as Array<Record<string, unknown>>
      return { toArray: () => rows }
    },
  }
}

type Plan = NonNullable<HeraAgentCapability["plan"]>
const ready = (counted: boolean): HeraAgentToolPlan => ({ position: "ready", counted })
const budget = (limit: () => number): Plan => (call) =>
  Effect.succeed(call.counted < limit() ? ready(true) : { position: "blocked", reason: "budget spent" })
const approval: Plan = () => Effect.succeed({ position: "waiting", reason: "needs a person" })

/** One agent object: its ledger's rows outlive `reopen()`, as they do an eviction. */
function host(plans: ReadonlyArray<Plan>, db = new DatabaseSync(":memory:"), operation: { id: string } = { id: "op-1" }) {
  const lines: string[] = []
  const ledger = planLedger(sqliteOf(db), () => 1, () => {})
  const gate = makeToolGate({
    agent: "probe",
    planners: plans.map((plan, n) => ({ name: `plan-${n}`, plan })),
    ledger,
    operations: {
      forConversation: async () => ({ operationId: operation.id, session: "1" }),
      forProviderSession: async () => undefined,
    },
    logger: createHeraLogger({ service: "test", sink: (line) => void lines.push(line) }),
  })
  const call = (taskId: number) =>
    gate(
      { type: "toolCall", id: `call_${taskId}`, name: "pay", arguments: {} } as ToolHookCall,
      { taskId, conversationId: 1 } as unknown as HookApi,
      undefined as never
    )
  return { call, db, ledger, lines, operation, reopen: (next = plans) => host(next, db, operation) }
}

describe("tool plans", () => {
  // admits: integration: a gate Pi runs again (every open and wake does) asking the plan instead of the ledger would admit a call its budget refused earlier.
  it("keeps a call refused after its budget is raised, and admits the next call", async () => {
    let limit = 1
    const agent = host([budget(() => limit)])
    expect(await agent.call(1)).toBeUndefined()
    expect(await agent.call(2)).toEqual({ block: "budget spent" })
    limit = 5
    expect(await agent.call(2)).toEqual({ block: "budget spent" })
    expect(await agent.reopen().call(2)).toEqual({ block: "budget spent" })
    expect(await agent.call(3)).toBeUndefined()
    // An admitted call asked again spends nothing more.
    await agent.reopen().call(3)
    expect(agent.ledger.counted({ taskId: 0, session: "1", callId: "", tool: "", runSession: "1", operationId: "op-1" })).toBe(2)
  })

  // admits: algorithmic: two calls of one round both reading the last free unit across the plan's await.
  it("admits one of two parallel calls when one unit is left", async () => {
    const slow: Plan = (call) => Effect.delay(budget(() => 1)(call), 5)
    const agent = host([slow])
    const answers = await Promise.all([agent.call(1), agent.call(2)])
    expect(answers.filter((a) => a === undefined)).toHaveLength(1)
    expect(answers.filter((a) => a !== undefined)).toEqual([{ block: "budget spent" }])
  })

  // admits: integration: an object that died between storing a decision and waking the call would hold it for ever, or a second decision would overturn the first.
  it("holds a call until the first decision, which a reopen reads without its signal", async () => {
    const agent = host([approval])
    expect(await agent.call(1)).toHaveProperty("sleep")
    expect(agent.ledger.waiting()).toMatchObject([{ session: "1", operationId: "op-1", callId: "call_1", tool: "pay", reason: "needs a person" }])
    expect(await agent.reopen().call(1)).toHaveProperty("sleep")

    expect(agent.ledger.decide({ session: "1", callId: "call_1", allowed: true })).toEqual({ taskId: 1, accepted: true })
    expect(agent.ledger.decide({ session: "1", callId: "call_1", allowed: false })).toEqual({ taskId: 1, accepted: false })
    expect(agent.ledger.waiting()).toEqual([])
    expect(await agent.reopen().call(1)).toBeUndefined()
    expect(agent.ledger.decide({ session: "1", callId: "call_1", allowed: false })).toBeUndefined()

    expect(await agent.call(2)).toHaveProperty("sleep")
    agent.ledger.decide({ session: "1", callId: "call_2", allowed: false, reason: "not this vendor" })
    expect(await agent.call(2)).toEqual({ block: "not this vendor" })
  })

  // admits: algorithmic: plan order and approval interact; an approval must not skip a budget that ran out while the call waited.
  it("checks the budget again when an approved call is admitted, and asks nobody about a blocked one", async () => {
    let limit = 1
    const agent = host([budget(() => limit), approval])
    expect(await agent.call(1)).toHaveProperty("sleep")
    limit = 0
    agent.ledger.decide({ session: "1", callId: "call_1", allowed: true })
    expect(await agent.call(1)).toEqual({ block: "budget spent" })
    expect(await agent.call(2)).toEqual({ block: "budget spent" })
    expect(agent.ledger.waiting()).toEqual([])
  })

  // admits: integration: a plan that dies admitting the call, or its message reaching the model or a log line.
  it("blocks a call whose plan dies, and logs only the error's name", async () => {
    const agent = host([() => Effect.die(new TypeError("secret detail"))])
    expect(await agent.call(1)).toEqual({ block: "the tool plan failed" })
    expect(agent.lines.join()).toContain("hera.agent.tool_plan_failed")
    expect(agent.lines.join()).toContain("TypeError")
    expect(agent.lines.join()).not.toContain("secret detail")
  })

  // admits: algorithmic: a new operation inheriting the count of the last one, or old rows piling up in the object.
  it("starts each operation with its own count and drops the last one's rows", async () => {
    const agent = host([budget(() => 1)])
    await agent.call(1)
    expect(await agent.call(2)).toHaveProperty("block")
    agent.operation.id = "op-2"
    expect(await agent.call(3)).toBeUndefined()
    expect(agent.ledger.answer(1, "settled")).toBeUndefined()
  })

  // admits: integration: a deploy that drops the last plan running a call nobody approved.
  it("still holds a call, and obeys its refusal, once the agent has no plans", async () => {
    const agent = host([approval])
    await agent.call(1)
    const later = agent.reopen([])
    expect(await later.call(1)).toHaveProperty("sleep")
    later.ledger.decide({ session: "1", callId: "call_1", allowed: false, reason: "no" })
    expect(await later.call(1)).toEqual({ block: "no" })
    expect(await later.call(2)).toBeUndefined()
  })

  // admits: algorithmic: pruning the row that alone can wake a call still held for an earlier operation.
  it("keeps a held call's row when another operation starts", async () => {
    const agent = host([(call) => (call.operationId === "op-1" ? approval(call) : Effect.succeed(ready(true)))])
    await agent.call(1)
    agent.operation.id = "op-2"
    await agent.call(2)
    expect(agent.ledger.waiting()).toHaveLength(1)
  })

  // admits: boundary-io: a storage failure's own text reaching the model through Pi's block reason.
  it("refuses with a fixed text when the ledger cannot be written", async () => {
    const agent = host([budget(() => 1)])
    agent.db.exec("CREATE TABLE _hera_agent_tool_plans (secret_column TEXT)")
    expect(await agent.call(1)).toEqual({ block: "the tool plan failed" })
    expect(agent.lines.join()).not.toContain("secret_column")
  })

  // admits: algorithmic: a cancelled wait listed for ever as waiting, or a settled call reopened by a cancel.
  it("stops listing a call cancelled while it waited", async () => {
    const agent = host([approval])
    await agent.call(1)
    agent.ledger.close(1)
    expect(agent.ledger.waiting()).toEqual([])
    agent.ledger.close(99)
    expect(agent.ledger.answer(99, "settled")).toBeUndefined()
  })
})

describe("composeCapabilities", () => {
  // admits: algorithmic: slot replacement, clearing and refilling fold over capability order.
  it("lets a later capability replace, clear and refill a slot, and joins tools and plans in order", () => {
    const tool = (name: string) => agentTool({ name, description: "d", input: Schema.Struct({}), execute: () => Effect.succeed("") })
    const plan = (_: HeraAgentPlanCall) => Effect.succeed(ready(false))
    const composed = composeCapabilities([tool("own")], [
      { name: "base", tools: [tool("a")], context: { policy: "old", tone: "terse", region: "uk" } },
      { name: "tenant", context: { policy: "new", tone: null, region: null }, plan },
      { name: "late", tools: [tool("b")], context: { region: "us" } },
    ])
    expect(composed.tools.map((t) => t.name)).toEqual(["own", "a", "b"])
    expect([...composed.slots]).toEqual([["policy", "new"], ["region", "us"]])
    expect(composed.planners.map((p) => p.name)).toEqual(["tenant"])
  })
})
