import type { MeterSql } from "../egress/meter.js"
import { assertAllowedModel, type HeraAgentRunModel, isAllowedModelId } from "../models/model-id.js"

export const HERA_AGENT_RUN_MODELS_TABLE = "_hera_agent_run_models"

/**
 * The model each operation was accepted with, in the object's SQLite. Pi keeps a model per session and
 * reads it again at every generation, so without this a model change would move a run in flight, and a
 * registration held only in memory would strand a run after an eviction.
 */
export interface HeraAgentRunModels {
  /** Pins `model` to the operation unless it already has a pin, and answers the pin in force. */
  readonly pin: (session: string, operationId: string, model: HeraAgentRunModel) => HeraAgentRunModel
  readonly get: (session: string, operationId: string) => HeraAgentRunModel | undefined
  /** Each distinct pinned model this version still allows. */
  readonly all: () => ReadonlyArray<HeraAgentRunModel>
}

/**
 * A choice made earlier, perhaps by an older version. Throws `AgentModelRefusedError` when this
 * version no longer allows its model; a fallback it no longer allows is dropped, so the run still goes.
 */
export function storedRunModel({ id, thinkingLevel, fallback }: HeraAgentRunModel): HeraAgentRunModel {
  const model = { id, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) }
  assertAllowedModel(model)
  if (fallback === null || !isAllowedModelId(fallback.id)) return { ...model, fallback: null }
  assertAllowedModel(fallback)
  return { ...model, fallback }
}

const parse = (stored: unknown): HeraAgentRunModel => storedRunModel(JSON.parse(String(stored)) as HeraAgentRunModel)

export function runModels(sql: MeterSql): HeraAgentRunModels {
  const exists = () =>
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", HERA_AGENT_RUN_MODELS_TABLE).toArray().length > 0
  const get: HeraAgentRunModels["get"] = (session, operationId) => {
    if (!exists()) return undefined
    const row = sql
      .exec(`SELECT model FROM ${HERA_AGENT_RUN_MODELS_TABLE} WHERE session = ? AND operation_id = ?`, session, operationId)
      .toArray()[0]
    return row === undefined ? undefined : parse(row.model)
  }
  return {
    get,
    pin(session, operationId, model) {
      sql.exec(
        `CREATE TABLE IF NOT EXISTS ${HERA_AGENT_RUN_MODELS_TABLE} (
           session TEXT NOT NULL, operation_id TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY (session, operation_id)
         )`
      )
      sql.exec(`INSERT OR IGNORE INTO ${HERA_AGENT_RUN_MODELS_TABLE} VALUES (?, ?, ?)`, session, operationId, JSON.stringify(model))
      return get(session, operationId) ?? model
    },
    all() {
      if (!exists()) return []
      return sql
        .exec(`SELECT DISTINCT model FROM ${HERA_AGENT_RUN_MODELS_TABLE}`)
        .toArray()
        .flatMap((row) => {
          try {
            return [parse(row.model)]
          } catch {
            return []
          }
        })
    },
  }
}
