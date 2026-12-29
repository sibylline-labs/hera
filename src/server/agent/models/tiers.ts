import * as Schema from "effect/Schema"
import { dials, type HeraDialSource } from "../../../core/config/dials.js"
import type { HeraManagedVariables } from "../../../core/config/managed-variables.js"
import { fn } from "../../../core/fn/index.js"
import { AgentModelRefusedError } from "../errors.js"
import {
  HERA_AGENT_THINKING_LEVELS,
  type HeraAgentModel,
  type HeraAgentThinkingLevel,
  type HeraGeminiModelId,
  isAllowedModelId,
  thinkingLevelsOf,
} from "./model-id.js"

/** What a model is for: fast and cheap, everyday work, or the most capable. */
export const HERA_MODEL_TIERS = ["flash", "general", "frontier"] as const
export type HeraModelTier = (typeof HERA_MODEL_TIERS)[number]

/** How hard a model thinks, on one scale for every provider; each model's own level is derived from it. */
export const HERA_MODEL_EFFORTS = ["low", "medium", "high"] as const
export type HeraModelEffort = (typeof HERA_MODEL_EFFORTS)[number]

/** What an agent asks for. Which model answers is the tier table's business, never the agent's. */
export interface HeraTierModel {
  readonly tier: HeraModelTier
  readonly effort: HeraModelEffort
}

/** The model behind each tier. A second provider joins by widening the id type. */
export type HeraTierTable = Readonly<Record<HeraModelTier, HeraGeminiModelId>>

export interface HeraTierReading {
  readonly models: HeraTierTable
  /** `variable`, or why a code default applies; `invalid` when any one tier's id was refused. */
  readonly source: HeraDialSource
}

const CODE_TABLE: HeraTierTable = {
  flash: "gemini-helium",
  general: "gemini-4-neon",
  frontier: "gemini-4-carbon",
}

/** One variable for the whole table: a run needs two tiers, and every agent of an isolate shares the read. */
const VARIABLE = "agents_model_tiers"

const table = dials({
  name: VARIABLE,
  defaults: CODE_TABLE as Readonly<Record<HeraModelTier, string>>,
  overrides: Schema.Struct({
    flash: Schema.optional(Schema.String),
    general: Schema.optional(Schema.String),
    frontier: Schema.optional(Schema.String),
  }),
})

/** The table in force. Never fails; a refused id costs only its own tier the override. */
const read = fn("HeraModelTiers.read")(function* (variables: HeraManagedVariables) {
  const { values, source } = yield* table.read(variables)
  const pick = (tier: HeraModelTier) => (isAllowedModelId(values[tier]) ? values[tier] : CODE_TABLE[tier])
  const models: HeraTierTable = { flash: pick("flash"), general: pick("general"), frontier: pick("frontier") }
  const refused = HERA_MODEL_TIERS.some((tier) => models[tier] !== values[tier])
  return { models, source: refused ? "invalid" : source } satisfies HeraTierReading
})

const rank = (level: HeraAgentThinkingLevel) => HERA_AGENT_THINKING_LEVELS.indexOf(level)

/** The model's highest level at or under `effort`, else its lowest. */
function levelFor(id: HeraGeminiModelId, effort: HeraModelEffort): HeraAgentThinkingLevel | undefined {
  const levels = thinkingLevelsOf(id)
  return levels.findLast((level) => rank(level) <= rank(effort)) ?? levels[0]
}

/** The model and thinking level `choice` means under `models`. */
export function resolveTier(choice: HeraTierModel, models: HeraTierTable = CODE_TABLE): HeraAgentModel {
  const id = models[choice.tier]
  return { id, thinkingLevel: levelFor(id, choice.effort) }
}

/** Throws `AgentModelRefusedError`, naming the field, for a tier or an effort that does not exist. */
export function assertTierModel(choice: HeraTierModel): void {
  if (!HERA_MODEL_TIERS.includes(choice.tier)) throw new AgentModelRefusedError({ field: "tier" })
  if (!HERA_MODEL_EFFORTS.includes(choice.effort)) throw new AgentModelRefusedError({ field: "effort" })
}

export const HeraModelTiers = {
  /** The managed variable: `{ "flash"?: id, "general"?: id, "frontier"?: id }`. */
  variable: VARIABLE,
  read,
  resolve: resolveTier,
} as const
