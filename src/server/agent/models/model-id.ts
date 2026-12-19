import { AgentModelRefusedError } from "../errors.js"

/**
 * The first catalog ids. The union stays closed at these three, because a consumer may key a total
 * table by it (`Record<HeraAgentModelId, Price>`); a new catalog row joins `HeraKnownAgentModelId`.
 */
export type HeraAgentModelId = "gemma-4-26b-a4b-it" | "gemini-4-argon" | "gemini-4-hydrogen"

/** Every id with a catalog row: pinned limits, prices and thinking levels. */
export type HeraKnownAgentModelId = HeraAgentModelId | "gemini-helium" | "gemini-4-neon"

/** Any Gemini or Gemma id. Narrow an untrusted string with `HeraAgentModels.isAllowed`. */
export type HeraGeminiModelId = `gemini-${string}` | `gemma-${string}`

export const HERA_AGENT_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
/** The same union as pi-ai's `ModelThinkingLevel`, spelled here so this module needs no Pi package. */
export type HeraAgentThinkingLevel = (typeof HERA_AGENT_THINKING_LEVELS)[number]

/** A model choice: an id and, when the model thinks, the level it thinks at. */
export interface HeraAgentModel {
  readonly id: HeraGeminiModelId
  readonly thinkingLevel?: HeraAgentThinkingLevel | undefined
}

/** The model one run uses from start to end, with the fallback it may be re-issued on (`null`: none). */
export interface HeraAgentRunModel extends HeraAgentModel {
  readonly fallback: HeraAgentModel | null
}

/** One path segment of a Gemini API model name: lowercase, no `/`, at most 64 characters after the family. */
const MODEL_ID = /^(?:gemini|gemma)-[a-z0-9][a-z0-9._-]{0,63}$/

/** `gemini-2.5-flash` is never selectable, and neither is a dated or suffixed variant of it. */
const BANNED = /^gemini-2\.5-flash(?:$|[._-])/

const LOW_TO_HIGH: ReadonlyArray<HeraAgentThinkingLevel> = ["low", "medium", "high"]
const MINIMAL_TO_HIGH: ReadonlyArray<HeraAgentThinkingLevel> = ["minimal", ...LOW_TO_HIGH]

/** The levels each catalog model accepts. */
const LEVELS: Readonly<Record<HeraKnownAgentModelId, ReadonlyArray<HeraAgentThinkingLevel>>> = {
  "gemma-4-26b-a4b-it": ["minimal", "high"],
  "gemini-4-argon": LOW_TO_HIGH,
  "gemini-4-hydrogen": LOW_TO_HIGH,
  "gemini-helium": MINIMAL_TO_HIGH,
  "gemini-4-neon": LOW_TO_HIGH,
}

export const isKnownModelId = (id: string): id is HeraKnownAgentModelId => Object.hasOwn(LEVELS, id)

/** Whether a Hera agent may run `id`: a well-formed Gemini or Gemma id that is not banned. */
export function isAllowedModelId(id: unknown): id is HeraGeminiModelId {
  return typeof id === "string" && MODEL_ID.test(id) && !BANNED.test(id)
}

/** The thinking levels `id` accepts, `off` aside; a model with no catalog row is taken to accept `minimal` to `high`. */
export function thinkingLevelsOf(id: HeraGeminiModelId): ReadonlyArray<HeraAgentThinkingLevel> {
  return isKnownModelId(id) ? LEVELS[id] : MINIMAL_TO_HIGH
}

/** Whether `id` can run at `level`. Only a Gemma model can stop thinking. */
export function supportsThinkingLevel(id: HeraGeminiModelId, level: HeraAgentThinkingLevel): boolean {
  return level === "off" ? id.startsWith("gemma-") : thinkingLevelsOf(id).includes(level)
}

/** Throws `AgentModelRefusedError`, naming the field, for a model no Hera agent may run. */
export function assertAllowedModel(model: HeraAgentModel): void {
  if (!isAllowedModelId(model.id)) throw new AgentModelRefusedError({ field: "id" })
  if (model.thinkingLevel !== undefined && !HERA_AGENT_THINKING_LEVELS.includes(model.thinkingLevel)) {
    throw new AgentModelRefusedError({ field: "thinkingLevel" })
  }
}

/** The code defaults: Gemma with thinking off, and Argon at `low` as the fallback. */
export const HeraAgentModels = {
  default: { id: "gemma-4-26b-a4b-it" } as HeraAgentModel,
  fallback: { id: "gemini-4-argon", thinkingLevel: "low" } as HeraAgentModel,
  ids: Object.keys(LEVELS) as ReadonlyArray<HeraKnownAgentModelId>,
  /** Whether an agent may run `id`, catalogued or not; narrows an untrusted string. */
  isAllowed: isAllowedModelId,
} as const
