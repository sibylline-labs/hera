import type { Api, Model, SimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai"
import { takesThinkingBudget } from "./thinking.js"

type Options = StreamOptions | SimpleStreamOptions | undefined

/**
 * Google's documented placeholder for a `functionCall` part whose thought signature is unknown
 * (https://ai.google.dev/gemini-api/docs/thought-signatures). pi-ai drops another model's
 * signatures when it replays history, and Gemini refuses a turn of unsigned tool calls
 * with `400 Function call is missing a thought_signature`.
 */
const UNSIGNED_FUNCTION_CALL = "skip_thought_signature_validator"

type PayloadPart = { readonly functionCall?: unknown; readonly thoughtSignature?: unknown }
type PayloadContent = { readonly parts?: ReadonlyArray<PayloadPart> }

const hasSignedCall = (parts: ReadonlyArray<PayloadPart>) =>
  parts.some((part) => part.functionCall !== undefined && part.thoughtSignature !== undefined)

/** `payload` with the unsigned `functionCall` parts of every turn `signs` accepts carrying the placeholder. */
function signFunctionCalls(payload: unknown, signs: (parts: ReadonlyArray<PayloadPart>) => boolean): unknown {
  if (typeof payload !== "object" || payload === null) return payload
  const contents = (payload as { readonly contents?: unknown }).contents
  if (!Array.isArray(contents)) return payload
  return {
    ...payload,
    contents: (contents as ReadonlyArray<PayloadContent>).map((content) =>
      Array.isArray(content.parts) && signs(content.parts)
        ? {
            ...content,
            parts: content.parts.map((part) =>
              part.functionCall !== undefined && part.thoughtSignature === undefined
                ? { ...part, thoughtSignature: UNSIGNED_FUNCTION_CALL }
                : part
            ),
          }
        : content
    ),
  }
}

const signing = (options: Options, signs: (parts: ReadonlyArray<PayloadPart>) => boolean): Options => {
  const onPayload = options?.onPayload
  return {
    ...options,
    onPayload: async (payload: unknown, model: Model<Api>) =>
      signFunctionCalls((await onPayload?.(payload, model)) ?? payload, signs),
  }
}

/** The fallback's options: the caller's `onPayload` runs first, then every unsigned call is signed. */
export const withSignedFunctionCalls = (options: Options): Options => signing(options, () => true)

/**
 * The primary's options. A session that moved to `model` replays another model's tool calls, so a turn
 * with no signed call at all is signed. A turn `model` wrote itself is left alone: Gemini signs only
 * the first of its parallel calls.
 */
export const withSignedForeignTurns = (options: Options, model: Model<Api>): Options =>
  model.id.startsWith("gemini-") && !takesThinkingBudget(model.id) ? signing(options, (parts) => !hasSignedCall(parts)) : options
