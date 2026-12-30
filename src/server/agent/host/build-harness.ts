import { type ConversationId, createRegistry, Harness, hook, ToolTask } from "@earendil-works/pi-durable"
import type { TelemetryContext } from "@earendil-works/pi-telemetry"
import type { HeraLogger } from "../../../core/logger/index.js"
import { composeCapabilities } from "../capability/compose.js"
import { HeraAgentEgress, type HeraAgentEgressModels, type HeraAgentUpstream } from "../egress/egress.js"
import type { HeraAgentMeter } from "../egress/meter.js"
import { HERA_AGENT_PROVIDER } from "../models/catalog.js"
import { toRegistration } from "../tool/registration.js"
import { makeAfterTool } from "./after-tool.js"
import { makeOperationResolver } from "./operation-resolver.js"
import type { PlanLedger } from "./plan-ledger.js"
import { type PromptChunkStore, promptSections } from "./prompt-chunks.js"
import type { HeraAgentRunModels } from "./run-models.js"
import { SealedPiHarness } from "./sealed-harness.js"
import { makeToolGate } from "./tool-gate.js"
import type { HeraAgentBinding, HeraAgentHost } from "./types.js"

/** What the harness reads from its host object. Functions are read at each open, not at construction. */
export interface HarnessParts<Env> {
  readonly host: HeraAgentHost<Env>
  readonly binding: HeraAgentBinding<Env>
  readonly env: Env
  readonly tenant: string
  readonly logger: HeraLogger
  readonly meter: HeraAgentMeter
  readonly pins: HeraAgentRunModels
  readonly plans: PlanLedger
  readonly chunks: PromptChunkStore
  readonly upstream: () => HeraAgentUpstream | undefined
  readonly telemetry: () => TelemetryContext | undefined
  readonly opened: (open: {
    readonly models: HeraAgentEgressModels
    /** Whether Pi already holds the operation. */
    readonly submitted: (session: string, operationId: string) => Promise<boolean>
  }) => void
}

/** The sealed Pi harness of one agent object: its tools, prompt and hooks on a registry, its models behind the egress. */
export function buildHarness<Env>(parts: HarnessParts<Env>, isSealed: () => boolean, flush: () => void): SealedPiHarness {
  const { host, env, logger, pins, plans } = parts
  const { def, model } = parts.binding
  return new SealedPiHarness(
    {
      harness: ({ storage, context, onWake }) => {
        const operations = makeOperationResolver(storage, context)
        const { tools, slots, planners } = composeCapabilities(def.tools(host), def.capabilities?.(host) ?? [])
        const { agent, instructions } = def
        const registry = createRegistry()
        registry.install({
          name: agent,
          sections: promptSections({ agent, instructions, slots, store: parts.chunks, operations, logger }),
          tools: tools.map((tool) => toRegistration(tool, operations)),
          hooks: [
            hook(ToolTask, {
              // Without plans too: a call held by an earlier version of the agent still needs its decision.
              beforeTool: makeToolGate({ agent, planners, ledger: plans, operations, logger }),
              afterTool: makeAfterTool({ tools, ledger: plans, operations }),
            }),
          ],
        })
        const models = HeraAgentEgress.make({
          config: def.egress(env),
          metadata: { tenant: parts.tenant, agent, service: def.service },
          model,
          fallback: model.fallback ?? undefined,
          meter: parts.meter,
          operationFor: async (sessionId) => (await operations.forProviderSession(sessionId))?.operationId,
          runModelFor: async (sessionId) => {
            const operation = await operations.forProviderSession(sessionId)
            return operation === undefined ? undefined : pins.get(operation.session, operation.operationId)
          },
          upstream: parts.upstream(),
        })
        for (const pinned of pins.all()) models.register(pinned)
        parts.opened({
          models,
          submitted: async (session, operationId) =>
            (await storage.submissionByRequest(Number(session) as ConversationId, operationId, context)) !== undefined,
        })
        const telemetry = parts.telemetry()
        const handleWake: typeof onWake = (wake) => {
          onWake(wake)
          if (!wake.active) flush()
        }
        return Harness.open(
          storage,
          { models, registry, onWake: handleWake, identity: { attribution: null }, ...(telemetry === undefined ? {} : { telemetry }) },
          context
        )
      },
      defaults: {
        model: { provider: HERA_AGENT_PROVIDER, id: model.id },
        ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
      },
    },
    isSealed,
    flush
  )
}
