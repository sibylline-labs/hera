import type { Api, Model, ModelThinkingLevel, SimpleStreamOptions } from "@earendil-works/pi-ai"
import { clampThinkingLevel } from "@earendil-works/pi-ai/models"

/** Gemini 1 and 2 take a token budget; every later Gemini and Gemma takes a discrete level. */
export const takesThinkingBudget = (modelId: string): boolean => /^gemini-[12](?:$|[.-])/.test(modelId)

/**
 * `payload` with pi-ai's token budget replaced by the discrete `level`. pi-ai 1.4.0 picks the wire
 * format from the version number in the model id, so an id without one (`gemini-helium`) would be
 * sent `thinkingBudget: -1` at every level.
 */
function withDiscreteLevel(payload: unknown, level: string): unknown {
  if (typeof payload !== "object" || payload === null) return payload
  const config = (payload as { readonly config?: { readonly thinkingConfig?: { readonly thinkingBudget?: unknown } } }).config
  if (config?.thinkingConfig?.thinkingBudget === undefined) return payload
  return { ...payload, config: { ...config, thinkingConfig: { includeThoughts: true, thinkingLevel: level.toUpperCase() } } }
}

/** `options` running at `level`, whatever the session asked for; `undefined` or `off` means thinking off. */
export function withThinking(
  options: SimpleStreamOptions,
  model: Model<Api>,
  level: ModelThinkingLevel | undefined
): SimpleStreamOptions {
  const { reasoning: _requested, ...rest } = options
  if (level === undefined || level === "off") return rest
  if (takesThinkingBudget(model.id)) return { ...rest, reasoning: level }
  const onPayload = options.onPayload
  return {
    ...rest,
    reasoning: level,
    onPayload: async (payload, m) =>
      withDiscreteLevel((await onPayload?.(payload, m)) ?? payload, clampThinkingLevel(model, level)),
  }
}
