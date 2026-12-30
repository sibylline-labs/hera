import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai"
import {
  type HeraAgentModel,
  type HeraGeminiModelId,
  type HeraKnownAgentModelId,
  isKnownModelId,
} from "./model-id.js"

/** The pi-ai provider id every catalog model is registered under. */
export const HERA_AGENT_PROVIDER = "google"

type CatalogRow = Omit<Model<"google-generative-ai">, "baseUrl" | "headers">

const INPUT_LIMITS = {
  maxRequestBytes: 20_971_520,
  images: { maxPerRequest: 3600, resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } },
} as const

/**
 * `gemini-4-hydrogen` is on no tier and is selectable only by name. Its id, thinking levels (`low`..`xhigh`,
 * default `high`) and prices (input $1.50, output $7.50, cache read $0.075 per 1M tokens) were read from https://ai.google.dev/gemini-api/docs/models,
 * /pricing and /thinking on Nov-18-2026. `xhigh` is left unmapped: pi-ai@1.12.0 resolves Google levels
 * only up to `high` and throws on `xhigh`.
 *
 * `gemini-helium` and `gemini-4-neon`: limits read from the Gemini API's `models/<id>`, and each thinking
 * level run against it, on Dec-19-2026. Neon refuses `minimal`; neither model can stop thinking.
 * `gemini-4-carbon`: the same reads on Dec-24-2026, and prices from /pricing. It also refuses `minimal`.
 */

/**
 * The catalog rows, copied from pi-ai@1.12.0 `providers/data/google.json` and pinned here so a Pi
 * bump cannot move a context window, cost or thinking map under a consumer (the pins check moves Pi
 * as one group; this table moves with it by hand).
 */
const ROWS: Readonly<Record<HeraKnownAgentModelId, CatalogRow>> = {
  "gemma-4-26b-a4b-it": {
    id: "gemma-4-26b-a4b-it",
    name: "Gemma 4 26B A4B IT",
    api: "google-generative-ai",
    provider: HERA_AGENT_PROVIDER,
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: "MINIMAL", low: null, medium: null, high: "HIGH" },
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262_144,
    maxTokens: 32_768,
    inputLimits: INPUT_LIMITS,
  },
  "gemini-4-hydrogen": {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    api: "google-generative-ai",
    provider: HERA_AGENT_PROVIDER,
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 32_768,
    inputLimits: INPUT_LIMITS,
  },
  "gemini-helium": {
    id: "gemini-helium",
    name: "Gemini Helium",
    api: "google-generative-ai",
    provider: HERA_AGENT_PROVIDER,
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    inputLimits: INPUT_LIMITS,
  },
  "gemini-4-neon": {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "google-generative-ai",
    provider: HERA_AGENT_PROVIDER,
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    inputLimits: INPUT_LIMITS,
  },
  "gemini-4-carbon": {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    api: "google-generative-ai",
    provider: HERA_AGENT_PROVIDER,
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 32_768,
    inputLimits: INPUT_LIMITS,
  },
}

/**
 * The row of an id with no catalog entry. Its cost is 0 because its price is unknown; the meter's
 * token counts stay exact, so price such a run from them.
 */
function uncataloguedRow(id: HeraGeminiModelId): CatalogRow {
  return { ...ROWS["gemini-helium"], id, name: id, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
}

/** The pi-ai `Model` for an id, from its catalog row or the standard one, routed at `baseUrl` with `headers`. */
export function catalogModel(
  id: HeraGeminiModelId,
  route: { readonly baseUrl: string; readonly headers: Readonly<Record<string, string>> }
): Model<Api> {
  return { ...(isKnownModelId(id) ? ROWS[id] : uncataloguedRow(id)), baseUrl: route.baseUrl, headers: { ...route.headers } }
}

/** The thinking level a stream for `modelId` must run at, or `undefined` for thinking off. */
export function thinkingLevelFor(
  modelId: string,
  selection: ReadonlyArray<HeraAgentModel>
): ModelThinkingLevel | undefined {
  return selection.find((m) => m.id === modelId)?.thinkingLevel
}
