import type { ConversationId, PromptSection } from "@earendil-works/pi-durable"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { HeraLogger } from "../../../core/logger/index.js"
import type { HeraAgentPromptChunk } from "../capability/types.js"
import type { MeterSql } from "../egress/meter.js"
import type { HeraAgentOperation, HeraAgentOperationResolver } from "./operation-resolver.js"

export const HERA_AGENT_PROMPT_CHUNKS_TABLE = "_hera_agent_prompt_chunks"

/**
 * The text each Effect chunk answered for a session's current operation. The first answer stands: Pi
 * renders the prompt before every request, and a run whose text changed under it could not be replayed.
 */
export interface PromptChunkStore {
  /** `undefined` before the slot has an answer; `null` when it answered nothing. */
  readonly get: (operation: HeraAgentOperation, slot: string) => string | null | undefined
  /** Stores `text` unless the slot has an answer, and answers the text in force. */
  readonly put: (operation: HeraAgentOperation, slot: string, text: string | null) => string | null
}

export function promptChunkStore(sql: MeterSql, assertOpen: () => void): PromptChunkStore {
  let created = false
  const create = () => {
    if (created) return
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${HERA_AGENT_PROMPT_CHUNKS_TABLE} (
         session TEXT NOT NULL, operation_id TEXT NOT NULL, slot TEXT NOT NULL, text TEXT,
         PRIMARY KEY (session, operation_id, slot)
       )`
    )
    created = true
  }
  const get: PromptChunkStore["get"] = ({ session, operationId }, slot) => {
    assertOpen()
    create()
    const row = sql
      .exec(`SELECT text FROM ${HERA_AGENT_PROMPT_CHUNKS_TABLE} WHERE session = ? AND operation_id = ? AND slot = ?`, session, operationId, slot)
      .toArray()[0]
    return row === undefined ? undefined : typeof row.text === "string" ? row.text : null
  }
  return {
    get,
    put(operation, slot, text) {
      assertOpen()
      create()
      const { session, operationId } = operation
      sql.exec(`DELETE FROM ${HERA_AGENT_PROMPT_CHUNKS_TABLE} WHERE session = ? AND operation_id <> ?`, session, operationId)
      sql.exec(`INSERT OR IGNORE INTO ${HERA_AGENT_PROMPT_CHUNKS_TABLE} VALUES (?, ?, ?, ?)`, session, operationId, slot, text)
      return get(operation, slot) ?? null
    },
  }
}

export interface PromptSectionsDeps {
  readonly agent: string
  readonly instructions: string
  readonly slots: ReadonlyMap<string, HeraAgentPromptChunk>
  readonly store: PromptChunkStore
  readonly operations: HeraAgentOperationResolver
  readonly logger: HeraLogger
}

/** Pi's sections for the agent: its instructions, then one tagged section per slot. */
export function promptSections({ agent, instructions, slots, store, operations, logger }: PromptSectionsDeps): PromptSection[] {
  const answer = async (slot: string, chunk: Exclude<HeraAgentPromptChunk, string>, conversationId: ConversationId) => {
    const operation = await operations.forConversation(conversationId)
    const stored = operation && store.get(operation, slot)
    if (stored !== undefined) return stored
    const run = { session: operation?.session ?? String(conversationId), operationId: operation?.operationId }
    const exit = await Effect.runPromiseExit(Effect.suspend(() => chunk(run)))
    if (Exit.isFailure(exit)) {
      const defect = Cause.squash(exit.cause)
      await Effect.runPromise(logger.warn("hera.agent.prompt_chunk_failed", { agent, slot, error: defect instanceof Error ? defect.name : "unknown" }))
      // Pi keeps the text the model already has for a section that throws, and asks again next request.
      throw new Error(`prompt chunk ${slot} failed`)
    }
    return operation === undefined ? exit.value : store.put(operation, slot, exit.value)
  }
  return [
    { key: "preamble", render: () => instructions, tag: false },
    ...[...slots].map(([key, chunk]): PromptSection => ({
      key,
      render: typeof chunk === "string" ? () => chunk : async (input) => (await answer(key, chunk, input.conversationId)) ?? undefined,
    })),
  ]
}
