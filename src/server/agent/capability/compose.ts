import type { HeraAgentTool } from "../tool/agent-tool.js"
import type { HeraAgentCapability, HeraAgentPromptChunk } from "./types.js"

/** A capability that decides tool calls. */
export type PlanningCapability = HeraAgentCapability & { readonly plan: NonNullable<HeraAgentCapability["plan"]> }

export interface ComposedCapabilities {
  readonly tools: ReadonlyArray<HeraAgentTool>
  /** The slots left once every capability has set or cleared its own, in the order they were filled. */
  readonly slots: ReadonlyMap<string, HeraAgentPromptChunk>
  readonly planners: ReadonlyArray<PlanningCapability>
}

const plans = (capability: HeraAgentCapability): capability is PlanningCapability => capability.plan !== undefined

/** Folds the agent's own tools and its capabilities in order. Pi refuses a repeated tool name or a bad slot name. */
export function composeCapabilities(
  tools: ReadonlyArray<HeraAgentTool>,
  capabilities: ReadonlyArray<HeraAgentCapability>
): ComposedCapabilities {
  const slots = new Map<string, HeraAgentPromptChunk>()
  for (const { context } of capabilities) {
    for (const [slot, chunk] of Object.entries(context ?? {})) {
      if (chunk === null) slots.delete(slot)
      else slots.set(slot, chunk)
    }
  }
  return { tools: [...tools, ...capabilities.flatMap((c) => c.tools ?? [])], slots, planners: capabilities.filter(plans) }
}
