import type { ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable"
import type { TelemetrySpan } from "@earendil-works/pi-telemetry"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { assertExportablePatterns } from "../../../core/schema/json-schema/pattern-guard.js"
import { wireSchema } from "../../../core/schema/json-schema/wire-ast.js"
import { AgentToolInputInvalidError } from "../errors.js"
import type { HeraAgentOperationResolver } from "../host/operation-resolver.js"
import { recordToolContent } from "../telemetry/content-recorder.js"
import type { HeraAgentTool, HeraAgentToolContext, HeraAgentToolHandler, HeraAgentToolOutput } from "./agent-tool.js"

/**
 * The tool's JSON Schema as Pi's `parameters` (a draft 2020-12 document; `$defs` kept).
 * Wire-side `Undefined` branches are normalized first so `Schema.optional` documents as absent-or-`T`
 * rather than nullable, matching `prepareArguments`, and unexportable `isPattern` flags fail closed.
 */
export function toolParameters(tool: HeraAgentTool): ToolRegistration["parameters"] {
  assertExportablePatterns(tool.input, tool.name, "Hera.agentTool")
  const document = Schema.toJsonSchemaDocument(wireSchema(tool.input))
  const defs = document.definitions
  return (Object.keys(defs).length === 0 ? document.schema : { ...document.schema, $defs: defs }) as ToolRegistration["parameters"]
}

/** The first line of a decode failure: what the model needs to retry, nothing more. */
function issueSummary(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause)
  const text = error instanceof Error ? error.message : String(error)
  return text.split("\n").slice(0, 3).join(" ").slice(0, 300)
}

const asResult = (output: HeraAgentToolOutput): ToolExecutionResult =>
  typeof output === "string"
    ? { output: [{ type: "text", text: output }] }
    : { output: [{ type: "text", text: output.text }], ...(output.isError === true ? { isError: true } : {}) }

/** A typed failure reaches the model as an error result naming its tag and code, never its text. */
function failureResult(cause: Cause.Cause<unknown>): ToolExecutionResult {
  const error = Cause.squash(cause)
  const { _tag, code } = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>
  const tag = typeof _tag === "string" ? _tag : error instanceof Error ? error.name : "Error"
  const suffix = typeof code === "string" ? ` (${code})` : ""
  return { output: [{ type: "text", text: `tool failed: ${tag}${suffix}` }], isError: true }
}

/** Decodes `args` with the tool's schema, runs `handler` on them and maps its exit to Pi's result. */
export async function runToolHandler(
  tool: HeraAgentTool,
  handler: HeraAgentToolHandler,
  args: unknown,
  context: HeraAgentToolContext
): Promise<ToolExecutionResult> {
  const program = Effect.flatMap(Schema.decodeUnknownEffect(tool.input)(args), (input) => handler(input, context))
  // The Pi tool boundary: a Promise API with no Hera runtime around it (rule ignores this file).
  const exit = await Effect.runPromiseExit(program)
  return Exit.isSuccess(exit) ? asResult(exit.value) : failureResult(exit.cause)
}

/**
 * Pi's registration for a Hera tool. This module and its siblings under
 * `src/server/agent/` are the only place a raw `ToolRegistration` is built.
 *
 * Invariants:
 *  - `prepareArguments` strictly decodes the RAW model arguments, before Pi's validator coerces
 *    them (`{key:3}` → `{key:"3"}`). A failure throws `agent_tool_input_invalid`, which
 *    Pi turns into an error tool result; `execute` never runs.
 *  - `execute` decodes again with `Schema.decodeUnknownEffect` for the typed value and hands the
 *    handler Pi's `callId`, the `session` and, with a `resolver`, the running `operationId`.
 */
export function toRegistration(tool: HeraAgentTool, resolver?: HeraAgentOperationResolver): ToolRegistration {
  const strict = Schema.decodeUnknownExit(tool.input)
  return {
    name: tool.name,
    description: tool.description,
    parameters: toolParameters(tool),
    replay: tool.replay,
    prepareArguments(raw: unknown) {
      const decoded = strict(raw)
      if (Exit.isFailure(decoded)) {
        const error = new AgentToolInputInvalidError({ tool: tool.name })
        throw new Error(`${error.code}: ${issueSummary(decoded.cause)}`)
      }
      return raw as never
    },
    async execute(args: unknown, api: ToolExecutionApi, invocation?: { readonly telemetry?: TelemetrySpan }): Promise<ToolExecutionResult> {
      const operation = await resolver?.forConversation(api.conversationId)
      const context = { callId: api.callId, session: String(api.conversationId), operationId: operation?.operationId }
      const result = await runToolHandler(tool, tool.execute, args, context)
      recordToolContent(invocation?.telemetry, args, result)
      return result
    },
  }
}
