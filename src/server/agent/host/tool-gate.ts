import { defineSignal, type HookApi, type ToolHookCall, type ToolHooks } from "@earendil-works/pi-durable"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { HeraLogger } from "../../../core/logger/index.js"
import type { PlanningCapability } from "../capability/compose.js"
import type { HeraAgentPlanCall, HeraAgentToolPlan } from "../capability/types.js"
import type { HeraAgentOperationResolver } from "./operation-resolver.js"
import type { PlanLedger, PlannedCall } from "./plan-ledger.js"

/** Wakes a held call. It carries nothing: the ledger holds the decision, so a lost signal loses none. */
export const TOOL_DECISION = defineSignal({ name: "hera.agent.tool_decision", version: 1, schema: { type: "object" } })
/** Each held call waits once, so one key per task is enough. */
export const TOOL_DECISION_KEY = "decision"

export interface ToolGateDeps {
  readonly agent: string
  readonly planners: ReadonlyArray<PlanningCapability>
  readonly ledger: PlanLedger
  readonly operations: HeraAgentOperationResolver
  readonly logger: HeraLogger
}

const HOLD = { sleep: { signals: [TOOL_DECISION.key(TOOL_DECISION_KEY)] } }
const DEAD_PLAN = { position: "blocked", reason: "the tool plan failed" } as const

type Gate = (...args: Parameters<NonNullable<ToolHooks["beforeTool"]>>) => Promise<Awaited<ReturnType<NonNullable<ToolHooks["beforeTool"]>>>>

/**
 * Pi's `beforeTool` gate over the agent's tool plans. Pi asks it again after an eviction and at every
 * wake, so a stored answer is returned as it is. Pi also asks for the calls of one round at once: the
 * count a plan was given is read again in the turn that stores its answer, and a change asks again.
 */
export function makeToolGate({ agent, planners, ledger, operations, logger }: ToolGateDeps): Gate {
  const failed = (capability: string, tool: string, error: unknown) =>
    Effect.runPromise(
      logger.warn("hera.agent.tool_plan_failed", { agent, capability, tool, error: error instanceof Error ? error.name : "unknown" })
    )

  const ask = async (planner: PlanningCapability, call: HeraAgentPlanCall): Promise<HeraAgentToolPlan> => {
    const exit = await Effect.runPromiseExit(Effect.suspend(() => planner.plan(call)))
    if (Exit.isSuccess(exit)) return exit.value
    await failed(planner.name, call.tool, Cause.squash(exit.cause))
    return DEAD_PLAN
  }

  /** Any `blocked` ends the round; else any `waiting`, unless already approved, holds the call. */
  const evaluate = async (call: HeraAgentPlanCall, approved: boolean): Promise<HeraAgentToolPlan> => {
    let held: HeraAgentToolPlan | undefined
    let counted = false
    for (const planner of planners) {
      const plan = await ask(planner, call)
      if (plan.position === "blocked") return plan
      if (plan.position === "ready") counted ||= plan.counted
      else {
        held ??= plan
        counted = true
      }
    }
    return held !== undefined && !approved ? held : { position: "ready", counted }
  }

  const planned = async (call: ToolHookCall, api: HookApi): Promise<PlannedCall> => {
    const session = String(api.conversationId)
    const operation = await operations.forConversation(api.conversationId)
    return {
      taskId: Number(api.taskId),
      session,
      callId: call.id,
      tool: call.name,
      runSession: operation?.session ?? session,
      operationId: operation?.operationId,
    }
  }

  const refuse = (reason: string) => ({ block: reason })

  const admit: Gate = async (call, api) => {
    const taskId = Number(api.taskId)
    const settled = ledger.answer(taskId, "settled")
    if (settled !== undefined) return settled.allowed ? undefined : refuse(settled.reason)
    const decision = ledger.answer(taskId, "decided")
    if (decision === undefined && ledger.isAsked(taskId)) return HOLD
    if (decision === undefined && planners.length === 0) return undefined
    const target = await planned(call, api)
    if (decision?.allowed === false) return refuse(ledger.settle(target, { ...decision, counted: false }).reason)
    for (;;) {
      const counted = ledger.counted(target)
      const { session, operationId, callId, tool } = target
      const plan = await evaluate({ session, operationId, callId, tool, input: call.arguments, counted }, decision !== undefined)
      if (ledger.counted(target) !== counted) continue
      if (plan.position === "waiting") {
        ledger.ask(target, plan.reason)
        return HOLD
      }
      const ready = plan.position === "ready"
      const outcome = ledger.settle(target, { allowed: ready, reason: ready ? "" : plan.reason, counted: ready && plan.counted })
      return outcome.allowed ? undefined : refuse(outcome.reason)
    }
  }
  // Pi would put a thrown message in the model's result.
  return async (call, api, context) => {
    try {
      return await admit(call, api, context)
    } catch (error) {
      await failed("ledger", call.name, error)
      return refuse(DEAD_PLAN.reason)
    }
  }
}
