/**
 * Reads what the meter needs from one raw Gemini stream chunk, as `onProviderStreamEvent` hands it
 * (`@google/genai` `GenerateContentResponse`): `usageMetadata` (running totals, so the last chunk is
 * the request's), the response's own metadata (`responseId`, `modelVersion`, the finish reason), and the AI Gateway's `cf-aig-log-id` response header from
 * `sdkHttpResponse.headers`.
 */
export interface ChunkUsage {
  readonly promptTokens: number
  readonly candidatesTokens: number
  readonly thoughtsTokens: number
  readonly cachedTokens: number
  readonly totalTokens: number
}

export interface ChunkReading {
  readonly usage: ChunkUsage | undefined
  readonly logId: string | undefined
  readonly responseId: string | undefined
  /** The model the provider says answered, which can be more exact than the id requested. */
  readonly responseModel: string | undefined
  /** The provider's own word for why the reply ended (`STOP`, `MAX_TOKENS`). */
  readonly finishReason: string | undefined
}

export const EMPTY_READING: ChunkReading = {
  usage: undefined,
  logId: undefined,
  responseId: undefined,
  responseModel: undefined,
  finishReason: undefined,
}

export const GATEWAY_LOG_ID_HEADER = "cf-aig-log-id"

const isRecord = (u: unknown): u is Record<string, unknown> => typeof u === "object" && u !== null

const count = (u: unknown): number => (typeof u === "number" && Number.isFinite(u) && u >= 0 ? u : 0)

function header(headers: unknown, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  if (!isRecord(headers)) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string" && value !== "") return value
  }
  return undefined
}

const text = (u: unknown): string | undefined => (typeof u === "string" && u !== "" ? u : undefined)

function finishReasonOf(candidates: unknown): string | undefined {
  const first: unknown = Array.isArray(candidates) ? candidates[0] : undefined
  return isRecord(first) ? text(first.finishReason) : undefined
}

export function readChunk(chunk: unknown): ChunkReading {
  if (!isRecord(chunk)) return EMPTY_READING
  const meta = chunk.usageMetadata
  const http = chunk.sdkHttpResponse
  return {
    usage: isRecord(meta)
      ? {
          promptTokens: count(meta.promptTokenCount),
          candidatesTokens: count(meta.candidatesTokenCount),
          thoughtsTokens: count(meta.thoughtsTokenCount),
          cachedTokens: count(meta.cachedContentTokenCount),
          totalTokens: count(meta.totalTokenCount),
        }
      : undefined,
    logId: isRecord(http) ? header(http.headers, GATEWAY_LOG_ID_HEADER) : undefined,
    responseId: text(chunk.responseId),
    responseModel: text(chunk.modelVersion),
    finishReason: finishReasonOf(chunk.candidates),
  }
}

/** Folds `next` into `acc`: the latest usage and finish reason, and the first ids seen, win. */
export function foldReading(acc: ChunkReading, next: ChunkReading): ChunkReading {
  return {
    usage: next.usage ?? acc.usage,
    logId: acc.logId ?? next.logId,
    responseId: acc.responseId ?? next.responseId,
    responseModel: acc.responseModel ?? next.responseModel,
    finishReason: next.finishReason ?? acc.finishReason,
  }
}
