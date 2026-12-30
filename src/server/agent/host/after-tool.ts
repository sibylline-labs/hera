import type { ToolExecutionResult, ToolHooks } from "@earendil-works/pi-durable"
import type { HeraAgentTool } from "../tool/agent-tool.js"
import { runToolHandler } from "../tool/registration.js"
import type { HeraAgentOperationResolver } from "./operation-resolver.js"
import type { PlanLedger } from "./plan-ledger.js"

export interface AfterToolDeps {
  readonly tools: ReadonlyArray<HeraAgentTool>
  readonly ledger: PlanLedger
  readonly operations: HeraAgentOperationResolver
}

const endedBy = (result: ToolExecutionResult, code: string): boolean => result.diagnostics?.some((d) => d.code === code) ?? false

/**
 * Pi's `afterTool` hook, which sees a result before it is stored, the ones Pi writes itself included:
 *  - a call that ends while a plan holds it (cancelled, or its tool gone after a deploy) stops waiting;
 *  - `interrupted`: the object died after `execute` began. A tool with `recover` answers instead of
 *    Pi's error; the call's task stays open until it has, so a second eviction asks `recover` again.
 */
export function makeAfterTool({ tools, ledger, operations }: AfterToolDeps): NonNullable<ToolHooks["afterTool"]> {
  const recoverable = new Map(tools.flatMap((tool) => (tool.recover === undefined ? [] : [[tool.name, { tool, recover: tool.recover }] as const])))
  return async (call, result, api) => {
    ledger.close(Number(api.taskId))
    const found = endedBy(result, "interrupted") ? recoverable.get(call.name) : undefined
    if (found === undefined) return undefined
    const operation = await operations.forConversation(api.conversationId)
    return runToolHandler(found.tool, found.recover, call.arguments, {
      callId: call.id,
      session: String(api.conversationId),
      operationId: operation?.operationId,
    })
  }
}
