import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  ModelThinkingLevel,
  ProviderStreams,
  SimpleStreamOptions,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai"
import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai/utils/event-stream"
import { thinkingLevelFor } from "../models/catalog.js"
import type { HeraAgentModel } from "../models/model-id.js"
import { recordChatContent } from "../telemetry/content-recorder.js"
import { deniedEgressHost } from "./allowlist.js"
import type { HeraAgentMeter } from "./meter.js"
import { EMPTY_READING, foldReading, readChunk, type ChunkReading } from "./provider-chunk.js"
import { withSignedForeignTurns, withSignedFunctionCalls } from "./sign-history.js"
import { withThinking } from "./thinking.js"

/** A pi-ai model and the level its requests run at; `undefined` for thinking off. */
export interface LevelledModel {
  readonly model: Model<Api>
  readonly level: ModelThinkingLevel | undefined
}

/** The models a run was pinned to when it was accepted. */
export interface PinnedRun extends LevelledModel {
  readonly fallback: LevelledModel | undefined
}

export interface MeteredStreamsDeps {
  readonly meter: HeraAgentMeter
  /** The models this agent may run, with their thinking levels: the primary first. */
  readonly selection: ReadonlyArray<HeraAgentModel>
  /** The pi-ai model of the catalog fallback, re-issued once when the primary fails empty. */
  readonly fallback: Model<Api> | undefined
  readonly now: () => number
  /** Which operation a request belongs to, by pi-ai's `options.sessionId`; absent, rows carry no `operationId`. */
  readonly operationFor?: ((sessionId: string | undefined) => Promise<string | undefined>) | undefined
  /**
   * The models the request's run is pinned to, by pi-ai's `options.sessionId`. They replace the
   * requested model, which Pi reads from the session and so can change during a run. `undefined` runs
   * the requested model. A rejection fails the request: an unreadable pin never runs another model.
   */
  readonly pinnedRun?: ((sessionId: string | undefined) => Promise<PinnedRun | undefined>) | undefined
}

type Options = StreamOptions | SimpleStreamOptions | undefined

const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** An already-failed stream: the request never left the object. */
export function refusedStream(model: Model<Api>, errorMessage: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  }
  queueMicrotask(() => {
    stream.push({ type: "error", reason: "error", error: message })
    stream.end(message)
  })
  return stream
}

const isTerminal = (e: AssistantMessageEvent) => e.type === "done" || e.type === "error"

/** One metered request: allowlist first, then the inner stream with its chunks observed. */
function issue(
  inner: ProviderStreams,
  deps: MeteredStreamsDeps,
  simple: boolean,
  { model, level }: LevelledModel,
  context: TranscriptContext,
  options: Options
): { readonly stream: AssistantMessageEventStream; readonly settle: () => void; readonly refused: boolean } {
  const denied = deniedEgressHost(model.baseUrl)
  if (denied !== undefined) {
    return { stream: refusedStream(model, `agent_egress_host_denied: ${denied}`), settle: () => {}, refused: true }
  }
  let reading: ChunkReading = EMPTY_READING
  let respondedAtMs: number | undefined
  const observe = options?.onProviderStreamEvent
  const observed = {
    ...options,
    onProviderStreamEvent: async (chunk: unknown, m: Model<Api>) => {
      respondedAtMs ??= deps.now()
      reading = foldReading(reading, readChunk(chunk))
      await observe?.(chunk, m)
    },
  }
  let stream: AssistantMessageEventStream
  try {
    stream = simple
    ? inner.streamSimple(model, context, withThinking(observed as SimpleStreamOptions, model, level))
    : inner.stream(model, context, observed)
  } catch (error) {
    // An adapter that throws before streaming (the Google one does for a missing key) fails the request.
    return { stream: refusedStream(model, `agent_egress_failed: ${error instanceof Error ? error.name : "unknown"}`), settle: () => {}, refused: true }
  }
  // Resolved when the request begins, while its operation is certainly the placed one.
  const operation = deps.operationFor?.(options?.sessionId)?.catch(() => undefined)
  const settle = () => {
    if (reading.usage === undefined) return
    const usage = reading.usage
    // With neither the gateway log id nor a response id the request cannot be deduplicated; it is
    // still metered under a fresh key rather than dropped (under-metering is the worse failure).
    const key = reading.logId ?? reading.responseId ?? `unkeyed-${crypto.randomUUID()}`
    const atMs = deps.now()
    const write = (operationId: string | undefined) =>
      deps.meter.record({
        logId: key,
        atMs,
        model: model.id,
        inputTokens: usage.promptTokens,
        candidatesTokens: usage.candidatesTokens,
        thoughtsTokens: usage.thoughtsTokens,
        cachedTokens: usage.cachedTokens,
        totalTokens: usage.totalTokens,
        ...(operationId === undefined ? {} : { operationId }),
        responseId: reading.responseId,
        responseModel: reading.responseModel,
        finishReason: reading.finishReason,
        respondedAtMs,
      })
    if (operation === undefined) write(undefined)
    else void operation.then(write)
  }
  return { stream, settle, refused: false }
}

type Events = AsyncIterator<AssistantMessageEvent>

/** The request a drain forwards, for its content: what was sent and the span Pi passed with it. */
interface Sent {
  readonly context: TranscriptContext
  readonly options: Options
}

/**
 * Forwards the rest of `events` into `out` after `held`, metering once when the request settles and
 * recording its content on the request's chat span (a no-op unless that span records content).
 */
async function drain(
  out: AssistantMessageEventStream,
  events: Events,
  first: IteratorResult<AssistantMessageEvent> | undefined,
  held: ReadonlyArray<AssistantMessageEvent>,
  settle: () => void,
  sent?: Sent | undefined
): Promise<void> {
  for (const event of held) out.push(event)
  for (let next = first ?? (await events.next()); !next.done; next = await events.next()) {
    const event = next.value
    if (isTerminal(event)) {
      settle()
      // The chat span is still open here: pi-ai ends it only once this terminal event reaches it.
      if (sent !== undefined) recordChatContent(sent.options?.telemetry, sent.context.messages, event.type === "done" ? event.message : event.error)
      out.push(event)
      out.end(event.type === "done" ? event.message : event.error)
      return
    }
    out.push(event)
  }
  settle()
  out.end()
}

/**
 * Wraps a `ProviderStreams` with Hera's egress rules:
 *  - a model whose `baseUrl` host is off the allowlist fails closed, before any request;
 *  - a pinned run's request goes to the run's model, whatever the session's model is by then;
 *  - `streamSimple` runs at Hera's thinking level for the model, or with thinking off;
 *  - one meter row per request from the last `usageMetadata` chunk, keyed `cf-aig-log-id`;
 *  - tool calls another model wrote are signed with the placeholder, which Gemini requires;
 *  - a primary that fails before any content is re-issued once on the fallback, with every
 *    unsigned `functionCall` part of its history signed with the placeholder.
 */
export function meteredStreams(inner: ProviderStreams, deps: MeteredStreamsDeps): ProviderStreams {
  const levelled = (model: Model<Api>): LevelledModel => ({ model, level: thinkingLevelFor(model.id, deps.selection) })
  const run = (simple: boolean) => (requested: Model<Api>, context: TranscriptContext, options?: Options) => {
    const out = createAssistantMessageEventStream()
    const forward = async () => {
      const pinned = await deps.pinnedRun?.(options?.sessionId)
      const chosen = pinned ?? levelled(requested)
      const primary = issue(inner, deps, simple, chosen, context, withSignedForeignTurns(options, chosen.model))
      const events = primary.stream[Symbol.asyncIterator]()
      const held: AssistantMessageEvent[] = []
      let next = await events.next()
      while (!next.done && next.value.type === "start") {
        held.push(next.value)
        next = await events.next()
      }
      const fallback = pinned !== undefined ? pinned.fallback : deps.fallback && levelled(deps.fallback)
      const failedEmpty = !next.done && next.value.type === "error" && next.value.reason === "error"
      // A refusal is Hera's own decision, not a model failure: it never falls back.
      if (failedEmpty && !primary.refused && fallback !== undefined && fallback.model.id !== chosen.model.id) {
        primary.settle()
        const second = issue(inner, deps, simple, fallback, context, withSignedFunctionCalls(options))
        return drain(out, second.stream[Symbol.asyncIterator](), undefined, [], second.settle, { context, options })
      }
      return drain(out, events, next, held, primary.settle, { context, options })
    }
    forward().catch((error: unknown) => {
      const failed = refusedStream(requested, `agent_egress_failed: ${error instanceof Error ? error.name : "unknown"}`)
      void drain(out, failed[Symbol.asyncIterator](), undefined, [], () => {})
    })
    return out
  }
  return { stream: run(false), streamSimple: run(true) }
}
