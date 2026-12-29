import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HERA_DIALS_DEFAULT_TIMEOUT_MS, type HeraDialSource } from "../../../core/config/dials.js"
import type { HeraManagedValue, HeraManagedVariables } from "../../../core/config/managed-variables.js"
import { fn } from "../../../core/fn/index.js"
import { AgentModelRefusedError } from "../errors.js"
import {
  HERA_AGENT_THINKING_LEVELS,
  type HeraAgentModel,
  type HeraAgentRunModel,
  type HeraAgentThinkingLevel,
  type HeraGeminiModelId,
  isAllowedModelId,
  supportsThinkingLevel,
} from "./model-id.js"
import {
  assertTierModel,
  HERA_MODEL_EFFORTS,
  HERA_MODEL_TIERS,
  HeraModelTiers,
  type HeraTierModel,
  type HeraTierTable,
  resolveTier,
} from "./tiers.js"

/** What an agent asks for when its code or its variable says nothing. */
const DEFAULT_MODEL: HeraTierModel = { tier: "flash", effort: "low" }

/** The fallback of a primary that names none: another tier, so one model's quota or outage never takes both. */
const defaultFallback = (primary: HeraTierModel): HeraTierModel => ({
  tier: primary.tier === "general" ? "flash" : "general",
  effort: "low",
})

/** A thinking level in either case: Google's own spelling is upper case. */
const Thinking = Schema.Literals([
  ...HERA_AGENT_THINKING_LEVELS,
  ...HERA_AGENT_THINKING_LEVELS.map((l) => l.toUpperCase() as Uppercase<HeraAgentThinkingLevel>),
])
const ById = Schema.Struct({ id: Schema.String, thinking: Schema.optional(Thinking) })
const ByTier = Schema.Struct({ tier: Schema.Literals(HERA_MODEL_TIERS), effort: Schema.optional(Schema.Literals(HERA_MODEL_EFFORTS)) })
const ChoiceValue = Schema.Union([Schema.String, ById, ByTier])
const fallback = Schema.optional(Schema.NullOr(ChoiceValue))

/** The variable's JSON: an id, `{ id, thinking? }` or `{ tier, effort? }`, the last two with a `fallback?`. Ids and levels are checked after the shape. */
const DialValue = Schema.Union([
  Schema.String,
  Schema.Struct({ ...ById.fields, fallback }),
  Schema.Struct({ ...ByTier.fields, fallback }),
])

const VARIABLE_NAME = /^[a-z_][a-z0-9_]*$/

/** What an agent's code asks for: a tier and its fallback tier (`null`: none). */
export interface HeraTierRun {
  readonly model: HeraTierModel
  readonly fallback: HeraTierModel | null
}

/** The code's choice with its defaults filled in. Throws `AgentModelRefusedError` for an unknown tier or effort, or a fallback on the primary's own tier. */
export function tierRun(model: HeraTierModel = DEFAULT_MODEL, named?: HeraTierModel | null): HeraTierRun {
  assertTierModel(model)
  const second = named === undefined ? defaultFallback(model) : named
  if (second !== null) {
    assertTierModel(second)
    if (second.tier === model.tier) throw new AgentModelRefusedError({ field: "fallback" })
  }
  return { model, fallback: second }
}

/** A run on `model`. A fallback on the same model would never be re-issued, so it reads as none. */
const runOn = (model: HeraAgentModel, second: HeraAgentModel | null): HeraAgentRunModel => ({
  ...model,
  fallback: second === null || second.id === model.id ? null : second,
})

/** The models `code` means under `table`; without one, under the code's own table. */
export const resolveRun = (code: HeraTierRun, table?: HeraTierTable): HeraAgentRunModel =>
  runOn(resolveTier(code.model, table), code.fallback === null ? null : resolveTier(code.fallback, table))

/** The level a value that names none runs at: the code default's when the model has it, else `low`, else off. */
function inheritedLevel(id: HeraGeminiModelId, code: HeraAgentModel): HeraAgentThinkingLevel | undefined {
  if (id === code.id) return code.thinkingLevel
  if (code.thinkingLevel !== undefined && supportsThinkingLevel(id, code.thinkingLevel)) return code.thinkingLevel
  return supportsThinkingLevel(id, "low") ? "low" : undefined
}

/** One choice as a model, or `undefined` for a refused id or a level the model does not have. */
function toModel(value: typeof ChoiceValue.Type, code: HeraTierModel, table: HeraTierTable): HeraAgentModel | undefined {
  if (typeof value !== "string" && "tier" in value) {
    return resolveTier({ tier: value.tier, effort: value.effort ?? code.effort }, table)
  }
  const { id, thinking } = typeof value === "string" ? { id: value, thinking: undefined } : value
  if (!isAllowedModelId(id)) return undefined
  const thinkingLevel =
    thinking === undefined ? inheritedLevel(id, resolveTier(code, table)) : (thinking.toLowerCase() as HeraAgentThinkingLevel)
  if (thinkingLevel === undefined) return { id }
  if (thinking !== undefined && !supportsThinkingLevel(id, thinkingLevel)) return undefined
  return { id, thinkingLevel }
}

/** The whole value as a run model over `code`, or `undefined` when any part of it is refused. */
function resolve(value: typeof DialValue.Type, code: HeraTierRun, table: HeraTierTable): HeraAgentRunModel | undefined {
  const model = toModel(value, code.model, table)
  if (model === undefined) return undefined
  const dialled = typeof value === "string" ? undefined : value.fallback
  if (dialled === undefined) return runOn(model, code.fallback === null ? null : resolveTier(code.fallback, table))
  if (dialled === null) return runOn(model, null)
  const second = toModel(dialled, code.fallback ?? code.model, table)
  return second === undefined ? undefined : runOn(model, second)
}

export interface HeraAgentModelDialOptions {
  /** The managed variable's name, in snake_case. */
  readonly name: string
  /** What to run when the variable is unset, unreadable or refused. Default: `flash` at `low`. */
  readonly model?: HeraTierModel | undefined
  /** The fallback when the variable names none, on another tier. Default: `general` at `low`, or `flash` for a `general` primary; `null` for none. */
  readonly fallback?: HeraTierModel | null | undefined
  readonly timeoutMs?: number | undefined
}

export interface HeraAgentModelReading {
  readonly model: HeraAgentRunModel
  /** `variable`, or why the code default applies. */
  readonly source: HeraDialSource
  /** The same for the tier table (`HeraModelTiers.variable`) the reading resolved tiers with. */
  readonly tiers: HeraDialSource
}

export interface HeraAgentModelDial {
  readonly name: string
  /** The code default under the code's own tier table. */
  readonly model: HeraAgentRunModel
  /** The model in force, read through `variables`. Never fails. */
  readonly read: (variables: HeraManagedVariables) => Effect.Effect<HeraAgentModelReading>
}

/**
 * A model choice read from one Logfire managed variable, over a tier the code asks for. An unset,
 * unreachable or malformed variable, a refused id and a level the model lacks each answer the code's
 * tier whole, with the reason. Throws `AgentModelRefusedError` for a refused code default or a name
 * that is not snake_case.
 */
function make(options: HeraAgentModelDialOptions): HeraAgentModelDial {
  if (!VARIABLE_NAME.test(options.name)) throw new AgentModelRefusedError({ field: "modelVariable" })
  const code = tierRun(options.model, options.fallback)
  const unreachable: HeraManagedValue<typeof DialValue.Type> = { value: "", source: "fallback", reason: "unreachable" }
  const get = (variables: HeraManagedVariables) =>
    variables.get(options.name, DialValue, "").pipe(
      Effect.timeoutOrElse({
        duration: options.timeoutMs ?? HERA_DIALS_DEFAULT_TIMEOUT_MS,
        orElse: () => Effect.succeed(unreachable),
      })
    )
  const read = fn("HeraAgentModelDial.read")(function* (variables: HeraManagedVariables) {
    const [got, tiers] = yield* Effect.all([get(variables), HeraModelTiers.read(variables)], { concurrency: "unbounded" })
    const byCode = (source: HeraDialSource) =>
      ({ model: resolveRun(code, tiers.models), source, tiers: tiers.source }) satisfies HeraAgentModelReading
    if (got.source === "fallback") return byCode(got.reason)
    const model = resolve(got.value, code, tiers.models)
    return model === undefined ? byCode("invalid") : ({ model, source: "variable", tiers: tiers.source } satisfies HeraAgentModelReading)
  })
  return { name: options.name, model: resolveRun(code), read }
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
