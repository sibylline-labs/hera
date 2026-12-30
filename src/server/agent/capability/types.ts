import type * as Effect from "effect/Effect"
import type { HeraAgentTool } from "../tool/agent-tool.js"

/** The run a prompt chunk or a tool plan is asked for. */
export interface HeraAgentRun {
  /** The conversation the run belongs to. */
  readonly session: string
  /** The id the run was submitted under; `undefined` when no operation is running. */
  readonly operationId: string | undefined
}

/**
 * One slot of the system prompt: fixed text, or an Effect of it. The Effect is evaluated once per
 * operation and its answer stored, so a run keeps its prompt through an eviction; `null` leaves the
 * slot out. It has no error channel: decide what the prompt says when a lookup fails.
 */
export type HeraAgentPromptChunk = string | ((run: HeraAgentRun) => Effect.Effect<string | null, never, never>)

/**
 * What may happen to one tool call.
 *  - `waiting`: held until `decideTool` allows or refuses it;
 *  - `blocked`: refused, with `reason` for the model. Final for this call: a budget raised later admits
 *    the next call, never this one;
 *  - `ready`: runs. `counted` says whether it spends the run's count.
 */
export type HeraAgentToolPlan =
  | { readonly position: "waiting" | "blocked"; readonly reason: string }
  | { readonly position: "ready"; readonly counted: boolean }

/** The call a tool plan decides. */
export interface HeraAgentPlanCall extends HeraAgentRun {
  readonly callId: string
  readonly tool: string
  /** The model's arguments, already accepted by the tool's schema and not decoded. */
  readonly input: unknown
  /** The run's counted calls admitted before this one. */
  readonly counted: number
}

/** Tools, prompt text and a tool plan that belong together, composed into an agent through `capabilities`. */
export interface HeraAgentCapability {
  /** Names the capability in log lines. */
  readonly name: string
  readonly tools?: ReadonlyArray<HeraAgentTool> | undefined
  /**
   * Prompt slots by name (`[a-z][a-z0-9_-]*`, not `preamble` or `instructions`), each sent as
   * `<name>…</name>` after the agent's instructions. A later capability replaces an earlier one's slot;
   * `null` clears it.
   */
  readonly context?: Readonly<Record<string, HeraAgentPromptChunk | null>> | undefined
  /**
   * Decides every tool call of the agent, not only this capability's. It may be asked more than once
   * before a call's answer is stored, so key a side effect (a notification) on `callId`. A plan that
   * dies blocks the call.
   */
  readonly plan?: ((call: HeraAgentPlanCall) => Effect.Effect<HeraAgentToolPlan, never, never>) | undefined
}

/** A call held by a `waiting` plan. */
export interface HeraAgentWaitingTool extends HeraAgentRun {
  readonly callId: string
  readonly tool: string
  readonly reason: string
  readonly atMs: number
}

export interface HeraAgentToolDecision {
  readonly session: string
  readonly callId: string
  readonly allowed: boolean
  /** Told to the model when the call is refused. */
  readonly reason?: string | undefined
}
