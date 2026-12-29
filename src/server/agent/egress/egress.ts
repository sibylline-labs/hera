import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai"
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models"
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy"
import * as Redacted from "effect/Redacted"
import { catalogModel, HERA_AGENT_PROVIDER } from "../models/catalog.js"
import { assertAllowedModel, type HeraAgentModel, HeraAgentModels, type HeraAgentRunModel } from "../models/model-id.js"
import { egressHeaders, type EgressMetadata, type HeraAgentEgressConfig, resolveEgressConfig } from "./config.js"
import type { HeraAgentMeter } from "./meter.js"
import { type LevelledModel, meteredStreams } from "./metered-streams.js"

/**
 * A model upstream: what speaks to the model once Hera's egress rules have passed. Production uses
 * pi-ai's Google Generative AI adapter; `@sibylline-labs/hera/testing/agent` serves a scripted one
 * through the same seam, so allowlist, thinking level and meter run unchanged in tests.
 */
export type HeraAgentUpstream = ProviderStreams

export interface HeraAgentEgressOptions {
  readonly config: HeraAgentEgressConfig
  readonly metadata: EgressMetadata
  /** The primary model and, optionally, the catalog fallback. */
  readonly model: HeraAgentModel
  readonly fallback?: HeraAgentModel | undefined
  readonly meter: HeraAgentMeter
  readonly upstream?: HeraAgentUpstream | undefined
  readonly now?: (() => number) | undefined
  /** Attributes each metered request to its operation; the `Hera.agent` host passes its resolver. */
  readonly operationFor?: ((sessionId: string | undefined) => Promise<string | undefined>) | undefined
  /**
   * The model the request's run is pinned to, which then replaces the requested one. `undefined` runs
   * the requested model; the `Hera.agent` host passes its stored pins.
   */
  readonly runModelFor?: ((sessionId: string | undefined) => Promise<HeraAgentRunModel | undefined>) | undefined
}

/** The egress registry: pi-ai `Models` that also take a model at run time. */
export interface HeraAgentEgressModels extends MutableModels {
  /** Registers `model` so a session can select it. Throws `AgentModelRefusedError` for a refused one. */
  readonly register: (model: HeraAgentModel) => void
}

/**
 * pi-ai `Models` with one provider (`google`) whose models are routed through the AI Gateway
 * `google-ai-studio` route. Fails closed on a missing config value or a refused model.
 */
function make(options: HeraAgentEgressOptions): HeraAgentEgressModels {
  const resolved = resolveEgressConfig(options.config)
  const route = { baseUrl: resolved.baseUrl, headers: egressHeaders(resolved, options.metadata) }
  const selection: HeraAgentModel[] = []
  // Every catalogued id resolves from the start: Pi fails a stored session whose model it cannot find, and the
  // model behind a tier changes under a session. `selection` alone decides the level a model runs at.
  const models = new Map<string, Model<Api>>(HeraAgentModels.ids.map((id) => [id, catalogModel(id, route)]))
  const register = (model: HeraAgentModel): void => {
    assertAllowedModel(model)
    if (selection.some((m) => m.id === model.id)) return
    selection.push(model)
    models.set(model.id, catalogModel(model.id, route))
  }
  register(options.model)
  if (options.fallback !== undefined) register(options.fallback)
  const levelled = (model: HeraAgentModel): LevelledModel => ({ model: catalogModel(model.id, route), level: model.thinkingLevel })
  const { runModelFor } = options
  const api = meteredStreams(options.upstream ?? googleGenerativeAIApi(), {
    meter: options.meter,
    selection,
    fallback: options.fallback === undefined ? undefined : catalogModel(options.fallback.id, route),
    now: options.now ?? Date.now,
    operationFor: options.operationFor,
    pinnedRun:
      runModelFor === undefined
        ? undefined
        : async (sessionId) => {
            const run = await runModelFor(sessionId)
            return run === undefined ? undefined : { ...levelled(run), fallback: run.fallback === null ? undefined : levelled(run.fallback) }
          },
  })
  const provider = createProvider({
    id: HERA_AGENT_PROVIDER,
    name: "Gemini API via Cloudflare AI Gateway",
    baseUrl: resolved.baseUrl,
    auth: {
      apiKey: {
        name: "Gemini API key",
        resolve: async () => ({ auth: { apiKey: Redacted.value(resolved.apiKey) } }),
      },
    },
    models: [],
    api,
  })
  const registered = () => [...models.values()]
  const registry = createModels()
  registry.setProvider({ ...provider, getModels: registered, getAllModels: registered })
  return Object.assign(registry, { register })
}

export const HeraAgentEgress = { make } as const
