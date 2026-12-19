import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HERA_DIALS_DEFAULT_TIMEOUT_MS, type HeraDialSource } from "../../../core/config/dials.js"
import type { HeraManagedVariables } from "../../../core/config/managed-variables.js"
import { fn } from "../../../core/fn/index.js"
import { AgentModelRefusedError } from "../errors.js"
import {
  HERA_AGENT_THINKING_LEVELS,
  type HeraAgentModel,
  HeraAgentModels,
  type HeraAgentRunModel,
  type HeraAgentThinkingLevel,
  type HeraGeminiModelId,
  assertAllowedModel,
  isAllowedModelId,
  supportsThinkingLevel,
} from "./model-id.js"

/** A thinking level in either case: Google's own spelling is upper case. */
const Thinking = Schema.Literals([
  ...HERA_AGENT_THINKING_LEVELS,
  ...HERA_AGENT_THINKING_LEVELS.map((l) => l.toUpperCase() as Uppercase<HeraAgentThinkingLevel>),
])
const Choice = Schema.Struct({ id: Schema.String, thinking: Schema.optional(Thinking) })
const ChoiceValue = Schema.Union([Schema.String, Choice])

/** The variable's JSON: an id, or `{ id, thinking?, fallback? }`. Ids and levels are checked after the shape. */
const DialValue = Schema.Union([
  Schema.String,
  Schema.Struct({ ...Choice.fields, fallback: Schema.optional(Schema.NullOr(ChoiceValue)) }),
])
type DialValue = typeof DialValue.Type

const VARIABLE_NAME = /^[a-z_][a-z0-9_]*$/

/** The level a value that names none runs at: the code default's when the model has it, else `low`, else off. */
function inheritedLevel(id: HeraGeminiModelId, code: HeraAgentModel): HeraAgentThinkingLevel | undefined {
  if (id === code.id) return code.thinkingLevel
  if (code.thinkingLevel !== undefined && supportsThinkingLevel(id, code.thinkingLevel)) return code.thinkingLevel
  return supportsThinkingLevel(id, "low") ? "low" : undefined
}

/** One choice as a model, or `undefined` for a refused id or a level the model does not have. */
function toModel(value: typeof ChoiceValue.Type, code: HeraAgentModel): HeraAgentModel | undefined {
  const { id, thinking } = typeof value === "string" ? { id: value, thinking: undefined } : value
  if (!isAllowedModelId(id)) return undefined
  const thinkingLevel = thinking === undefined ? inheritedLevel(id, code) : (thinking.toLowerCase() as HeraAgentThinkingLevel)
  if (thinkingLevel === undefined) return { id }
  if (thinking !== undefined && !supportsThinkingLevel(id, thinkingLevel)) return undefined
  return { id, thinkingLevel }
}

/** The whole value as a run model over `code`, or `undefined` when any part of it is refused. */
function resolve(value: DialValue, code: HeraAgentRunModel): HeraAgentRunModel | undefined {
  const model = toModel(value, code)
  if (model === undefined) return undefined
  const dialled = typeof value === "string" ? undefined : value.fallback
  if (dialled === undefined) return { ...model, fallback: code.fallback }
  if (dialled === null) return { ...model, fallback: null }
  const fallback = toModel(dialled, code.fallback ?? code)
  return fallback === undefined ? undefined : { ...model, fallback }
}

export interface HeraAgentModelDialOptions {
  /** The managed variable's name, in snake_case. */
  readonly name: string
  /** The model in force when the variable is unset, unreadable or refused. Default `HeraAgentModels.default`. */
  readonly model?: HeraAgentModel | undefined
  /** The fallback when the variable names none. Default `HeraAgentModels.fallback`; `null` for none. */
  readonly fallback?: HeraAgentModel | null | undefined
  readonly timeoutMs?: number | undefined
}

export interface HeraAgentModelReading {
  readonly model: HeraAgentRunModel
  /** `variable`, or why the code default applies. */
  readonly source: HeraDialSource
}

export interface HeraAgentModelDial {
  readonly name: string
  /** The code default this dial falls back to. */
  readonly model: HeraAgentRunModel
  /** The model in force, read through `variables`. Never fails. */
  readonly read: (variables: HeraManagedVariables) => Effect.Effect<HeraAgentModelReading>
}

/**
 * A model choice read from one Logfire managed variable. An unset, unreachable or malformed variable,
 * a refused id and a level the model lacks each answer the code default whole, with the reason.
 * Throws `AgentModelRefusedError` for a refused code default or a name that is not snake_case.
 */
function make(options: HeraAgentModelDialOptions): HeraAgentModelDial {
  if (!VARIABLE_NAME.test(options.name)) throw new AgentModelRefusedError({ field: "modelVariable" })
  const code = runModel(options.model ?? HeraAgentModels.default, options.fallback)
  const timedOut: HeraAgentModelReading = { model: code, source: "unreachable" }
  const fetchReading = fn("HeraAgentModelDial.read")(function* (variables: HeraManagedVariables) {
    const got = yield* variables.get(options.name, DialValue, code.id)
    if (got.source === "fallback") return { model: code, source: got.reason } satisfies HeraAgentModelReading
    const model = resolve(got.value, code)
    return (model === undefined ? { model: code, source: "invalid" } : { model, source: "variable" }) satisfies HeraAgentModelReading
  })
  return {
    name: options.name,
    model: code,
    read: (variables) =>
      fetchReading(variables).pipe(
        Effect.timeoutOrElse({
          duration: options.timeoutMs ?? HERA_DIALS_DEFAULT_TIMEOUT_MS,
          orElse: () => Effect.succeed(timedOut),
        })
      ),
  }
}

/** `model` with the fallback it runs with. Throws `AgentModelRefusedError` for a refused id or level. */
export function runModel(model: HeraAgentModel, fallback: HeraAgentModel | null | undefined): HeraAgentRunModel {
  const resolved = fallback === undefined ? HeraAgentModels.fallback : fallback
  assertAllowedModel(model)
  if (resolved !== null) assertAllowedModel(resolved)
  return {
    id: model.id,
    ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
    fallback: resolved,
  }
}

/**
 * The variable an agent reads by default: `support.triage@2` reads `agents_support_triage_model`.
 * A trailing `@<version>` is dropped, so a new version of an agent keeps its variable.
 */
function variableName(agent: string): string {
  const snake = agent
    .replace(/@[^@]*$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
  if (snake === "") throw new AgentModelRefusedError({ field: "modelVariable" })
  return `agents_${snake}_model`
}

export const HeraAgentModelDial = { make, variableName } as const
