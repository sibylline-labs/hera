import type { TelemetryCarrier } from "@earendil-works/pi-telemetry"
import type { HeraManagedVariables } from "../../../core/config/managed-variables.js"
import type { TenantDurableObject } from "../../durable-object/tenant-do.js"
import type { HeraTenantDurableObjectOptions } from "../../durable-object/types.js"
import type { HeraAgentCapability, HeraAgentToolDecision, HeraAgentWaitingTool } from "../capability/types.js"
import type { HeraAgentEgressConfig } from "../egress/config.js"
import type { HeraAgentModelDial } from "../models/dial.js"
import type { HeraAgentRunModel } from "../models/model-id.js"
import type { HeraTierModel } from "../models/tiers.js"
import type { HeraAgentTelemetryOptions } from "../telemetry/index.js"
import type { HeraAgentTool } from "../tool/agent-tool.js"

/** What the host's telemetry needs from the consumer; Hera fills in service, tenant and `waitUntil`. */
export type HeraAgentTelemetryConfig = Omit<HeraAgentTelemetryOptions, "service" | "tenant" | "waitUntil">

export interface HeraAgentDef<Env> {
  /** The Worker service name (logs, gateway metadata, span resource). */
  readonly service: string
  /** The agent's name: its registry extension and `gen_ai.agent.name`. */
  readonly agent: string
  /** The system instructions every request starts with. */
  readonly instructions: string
  /** The tools, built once per open. Only `Hera.agentTool` builds a `HeraAgentTool`. */
  readonly tools: (host: HeraAgentHost<Env>) => ReadonlyArray<HeraAgentTool>
  /** Tools, prompt slots and tool plans composed in order, built once per open. */
  readonly capabilities?: ((host: HeraAgentHost<Env>) => ReadonlyArray<HeraAgentCapability>) | undefined
  /**
   * The managed-variable reader (`HeraConfig.dialReaders().reader(...)`) each new run's model is read
   * through. Omitted, every run uses the session's model, which starts as `model`.
   */
  readonly variables?: ((env: Env) => HeraManagedVariables) | undefined
  /** The variable's name. Default `agents_<agent in snake_case, without @version>_model`. */
  readonly modelVariable?: string | undefined
  /**
   * The tier and effort in force when the variable gives no valid model. Default: `flash` at `low`. A specific
   * model is named in the agent's variable, never here.
   */
  readonly model?: HeraTierModel | undefined
  /** On another tier than `model`. Default: `general` at `low`, or `flash` for a `general` primary; `null` runs with no fallback. */
  readonly fallback?: HeraTierModel | null | undefined
  /** The model egress, read from the consumer's own env (the Gemini key is its Worker secret). */
  readonly egress: (env: Env) => HeraAgentEgressConfig
  /** GenAI span export; omitted, Pi runs with no telemetry. */
  readonly telemetry?: ((env: Env) => HeraAgentTelemetryConfig | undefined) | undefined
  readonly durableObject?: Omit<HeraTenantDurableObjectOptions, "service"> | undefined
}

/** What one `Hera.agent(def)` call fixes for every object of its class. */
export interface HeraAgentBinding<Env> {
  readonly def: HeraAgentDef<Env>
  /** The code default a run starts on when no variable answers. */
  readonly model: HeraAgentRunModel
  /** The model variable's dial, built once per class. */
  readonly dial: () => HeraAgentModelDial
}

/** A durable submission: its id is the idempotency key, so a resubmit answers `accepted: false`. */
export interface HeraAgentReceipt {
  readonly operationId: string
  readonly session: string
  readonly accepted: boolean
  /** The model the run is pinned to; absent when the run uses its session's model (no `variables`, no `submit({ model })`). */
  readonly model?: HeraAgentRunModel | undefined
}

export interface HeraAgentSubmit {
  readonly operationId: string
  readonly prompt: string
  readonly session?: string | undefined
  /** Runs on this model instead of reading the variable: a choice `resolveModel()` answered earlier. */
  readonly model?: HeraAgentRunModel | undefined
  /**
   * The run's carrier from `agentTelemetry.startRun()`: the run's `chat` and `execute_tool` spans parent under
   * its `invoke_agent` span, which you end with `invokeAgent({ run })`. Pi stores it with the operation, so a
   * resubmit keeps the first. Omitted, the run's spans are roots of one trace.
   */
  readonly run?: TelemetryCarrier | undefined
}

/** The doors and seams every `Hera.agent` class has. */
export interface HeraAgentHost<Env> extends TenantDurableObject<Env> {
  submit(input: HeraAgentSubmit): Promise<HeraAgentReceipt>
  cancel(input: { readonly operationId: string; readonly session?: string | undefined }): Promise<{ readonly cancelled: boolean }>
  /** The calls a `waiting` plan holds, oldest first. */
  waitingTools(): Promise<ReadonlyArray<HeraAgentWaitingTool>>
  /**
   * Answers a held call and wakes its run. The first decision stands: `accepted` is `false` for a call
   * that has one or is not waiting. It checks no caller; the door that exposes it does.
   */
  decideTool(decision: HeraAgentToolDecision): Promise<{ readonly accepted: boolean }>
  dispose(): Promise<void>
}
