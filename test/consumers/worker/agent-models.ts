import { HeraConfig } from "@sibylline-labs/hera/config"
import { Hera, type HeraAgentEgressConfig } from "@sibylline-labs/hera/agent"
import {
  type HeraAgentModel,
  HeraAgentModelDial,
  type HeraAgentModelId,
  HeraAgentModels,
  type HeraKnownAgentModelId,
} from "@sibylline-labs/hera/agent/models"

// A total table keyed by `HeraAgentModelId` must keep compiling when the catalog gains a model.
export const prices: Readonly<Record<HeraAgentModelId, number>> = {
  "gemma-4-26b-a4b-it": 1,
  "gemini-4-argon": 2,
  "gemini-4-hydrogen": 3,
}
export const known: HeraKnownAgentModelId = "gemini-helium"

/** An untrusted string becomes a model only through the check. */
export const checked = (id: string): HeraAgentModel => (HeraAgentModels.isAllowed(id) ? { id } : HeraAgentModels.default)

// @ts-expect-error: an unchecked string is not a model id
export const unchecked = (id: string): HeraAgentModel => ({ id })

/** A caller with no agent reads the same dial. */
const readers = HeraConfig.dialReaders()
export const draftModel = HeraAgentModelDial.make({ name: "draft_model", model: { id: "gemini-helium", thinkingLevel: "low" } })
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
  variables: (env) => readers.reader({ token: env.LOGFIRE_READ_TOKEN, base: env.LOGFIRE_BASE_URL }),
  egress: (env) => env.egress,
}) {
  async admit(operationId: string) {
    const model = await this.resolveModel()
    const receipt = await this.submit({ operationId, prompt: "go", model })
    return receipt.model?.id
  }
}
