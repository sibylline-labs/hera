import type { Context } from "@earendil-works/chord/context"
import type { ConversationId, Storage } from "@earendil-works/pi-durable"
import type { TelemetryCarrier } from "@earendil-works/pi-telemetry"
import type { MeterSql } from "../egress/meter.js"

/** The slice of Pi's `Storage` the resolver reads. */
export type OperationStorage = Pick<Storage, "scanSubmissions" | "conversation" | "findDocument" | "document">

/** The Pi operation a unit of work belongs to: `operationId` is the id given to `submit`. */
export interface HeraAgentOperation {
  readonly operationId: string
  readonly session: string
}

export interface HeraAgentOperationResolver {
  /** The running operation of a conversation (a child conversation resolves through its owner). */
  readonly forConversation: (conversationId: ConversationId) => Promise<HeraAgentOperation | undefined>
  /** The running operation whose conversation's provider `sessionId` (pi-ai's `options.sessionId`) is `sessionId`. */
  readonly forProviderSession: (sessionId: string | undefined) => Promise<HeraAgentOperation | undefined>
}

const PROVIDER_KIND = "pi.provider"
const PAGE = 100
const MAX_OWNER_DEPTH = 8

/**
 * Resolves operation attribution from Pi's durable submission records. `PiHarness` admits every
 * operation as a conversation submission keyed by `requestId = operationId`, an input with `whenBusy:
 * "followUp"` or a `continue` of an idle conversation, so a conversation runs one operation at a time:
 * its earliest `placed` submission with a `requestId` is the running one.
 */
export function makeOperationResolver(storage: OperationStorage, context: Context): HeraAgentOperationResolver {
  const running = async (conversationId: ConversationId): Promise<HeraAgentOperation | undefined> => {
    const page = await storage.scanSubmissions({ conversationId, status: "placed", order: "ascending" }, PAGE, undefined, context)
    const record = page.items.find((s) => s.type !== "write" && s.requestId !== undefined)
    return record?.requestId === undefined ? undefined : { operationId: record.requestId, session: String(conversationId) }
  }

  const forConversation: HeraAgentOperationResolver["forConversation"] = async (conversationId) => {
    let id: ConversationId | undefined = conversationId
    for (let depth = 0; id !== undefined && depth < MAX_OWNER_DEPTH; depth++) {
      const found = await running(id)
      if (found !== undefined) return found
      id = (await storage.conversation(id, context))?.owner?.conversationId
    }
    return undefined
  }

  const providerSession = async (conversationId: ConversationId): Promise<string | undefined> => {
    const record = await storage.findDocument({ kind: PROVIDER_KIND, scope: { kind: "conversation", conversationId } }, "current", context)
    const stored = record === undefined ? undefined : await storage.document(record.id, "current", context)
    const value = stored?.value.sessionId
    return typeof value === "string" ? value : undefined
  }

  const forProviderSession: HeraAgentOperationResolver["forProviderSession"] = async (sessionId) => {
    if (sessionId === undefined) return undefined
    const page = await storage.scanSubmissions({ status: "placed", order: "ascending" }, PAGE, undefined, context)
    for (const conversationId of new Set(page.items.map((s) => s.conversationId))) {
      if ((await providerSession(conversationId)) === sessionId) return forConversation(conversationId)
    }
    return undefined
  }

  return { forConversation, forProviderSession }
}

/**
 * Reads the trace carrier Pi stored for operation `operationId` of conversation `session`, or, with no
 * `operationId`, for the conversation's newest task; `undefined` when there is none. Both filter on columns Pi
 * indexes; a filter on the JSON record would scan the table.
 */
export function readRunTraceCarrier(sql: MeterSql, session: string, operationId?: string | undefined): TelemetryCarrier | undefined {
  try {
    const table = operationId === undefined ? "pi_tasks" : "pi_submissions"
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length === 0) return undefined
    const rows =
      operationId === undefined
        ? sql.exec("SELECT record FROM pi_tasks WHERE conversation_id = ? ORDER BY id DESC LIMIT 1", session)
        : sql.exec("SELECT record FROM pi_submissions WHERE conversation_id = ? AND request_id = ?", session, operationId)
    const raw = rows.toArray()[0]?.record
    if (typeof raw !== "string") return undefined
    const trace = (JSON.parse(raw) as { readonly trace?: unknown }).trace
    return typeof trace === "object" && trace !== null && typeof (trace as TelemetryCarrier)["traceparent"] === "string"
      ? (trace as TelemetryCarrier)
      : undefined
  } catch {
    return undefined
  }
}
