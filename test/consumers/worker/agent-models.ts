import { HeraConfig } from "@sibylline-labs/hera/config"
import { Hera, type HeraAgentEgressConfig } from "@sibylline-labs/hera/agent"
import {
  type HeraAgentModel,
  HeraAgentModelDial,
  HeraAgentModels,
  type HeraKnownAgentModelId,
  HeraModelTiers,
} from "@sibylline-labs/hera/agent/models"

export const known: HeraKnownAgentModelId = "gemini-helium"

/** An untrusted string becomes a model only through the check. */
export const checked = (id: string): HeraAgentModel => (HeraAgentModels.isAllowed(id) ? { id } : HeraModelTiers.resolve({ tier: "flash", effort: "low" }))

// @ts-expect-error: an unchecked string is not a model id
export const unchecked = (id: string): HeraAgentModel => ({ id })

/** A caller with no agent reads the same dial. */
const readers = HeraConfig.dialReaders()
export const draftModel = HeraAgentModelDial.make({ name: "draft_model", model: { tier: "flash", effort: "low" } })
  .read(readers.reader({ token: undefined, base: undefined }))

interface Env {
  readonly LOGFIRE_READ_TOKEN: string
  readonly LOGFIRE_BASE_URL: string
  readonly egress: HeraAgentEgressConfig
}

/** Resolve at admission, persist, and start on the stored choice. */
export class Dialled extends Hera.agent<Env>({
  service: "consumer",
  agent: "consumer.agent@1",
  instructions: "",
  tools: () => [],
  model: { tier: "flash", effort: "medium" },
  variables: (env) => readers.reader({ token: env.LOGFIRE_READ_TOKEN, base: env.LOGFIRE_BASE_URL }),
  egress: (env) => env.egress,
}) {
  async admit(operationId: string) {
    const model = await this.resolveModel()
    const receipt = await this.submit({ operationId, prompt: "go", model })
    return receipt.model?.id
  }
}

declare const egress: HeraAgentEgressConfig
const base = { service: "consumer", agent: "consumer.agent@1", instructions: "", tools: () => [], egress: () => egress }

// @ts-expect-error: an agent asks for a tier; a specific model is named in its managed variable
export class NamesAModel extends Hera.agent({ ...base, model: { id: "gemini-helium", thinkingLevel: "low" } }) {}

// @ts-expect-error: the fallback is a tier too
export class NamesAFallback extends Hera.agent({ ...base, fallback: { id: "gemini-4-neon" } }) {}
