import type { HeraAgentToolDecision, HeraAgentWaitingTool } from "../capability/types.js"
import type { MeterSql } from "../egress/meter.js"

export const HERA_AGENT_TOOL_PLANS_TABLE = "_hera_agent_tool_plans"

/** The Pi tool task a call runs as, and the operation whose count it spends. */
export interface PlannedCall {
  readonly taskId: number
  /** The conversation the call was made in. */
  readonly session: string
  readonly callId: string
  readonly tool: string
  /** The operation's session, which is `session` except for a call made in a child conversation. */
  readonly runSession: string
  readonly operationId: string | undefined
}

/** A stored answer: whether the call runs, and why not. */
export interface PlanAnswer {
  readonly allowed: boolean
  readonly reason: string
}

type Step = "asked" | "decided" | "settled"

/**
 * What each gated call was told. A call has at most three rows: `asked` when a plan held it, `decided`
 * when someone answered, `settled` when it was admitted or refused. Rows are inserted once and never
 * updated, so an answer cannot change afterwards, whatever budget is granted later.
 */
export interface PlanLedger {
  readonly answer: (taskId: number, step: "decided" | "settled") => PlanAnswer | undefined
  readonly isAsked: (taskId: number) => boolean
  /** The counted calls admitted for the operation. */
  readonly counted: (call: PlannedCall) => number
  readonly ask: (call: PlannedCall, reason: string) => void
  /** Stores the outcome unless the call has one, and answers the outcome in force. */
  readonly settle: (call: PlannedCall, answer: PlanAnswer & { readonly counted: boolean }) => PlanAnswer
  /** Refuses a held call that ended before it was admitted; nothing for any other. */
  readonly close: (taskId: number) => void
  readonly waiting: () => ReadonlyArray<HeraAgentWaitingTool>
  /** `undefined` for a call that is not waiting; `accepted: false` when an earlier decision stands. */
  readonly decide: (decision: HeraAgentToolDecision) => { readonly taskId: number; readonly accepted: boolean } | undefined
}

const T = HERA_AGENT_TOOL_PLANS_TABLE
const UNSETTLED = `step = 'asked' AND NOT EXISTS (SELECT 1 FROM ${T} s WHERE s.task_id = ${T}.task_id AND s.step = 'settled')`

export function planLedger(sql: MeterSql, now: () => number, assertOpen: () => void): PlanLedger {
  const exists = () => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", T).toArray().length > 0
  const insert = (step: Step, call: PlannedCall, { allowed, reason, counted }: PlanAnswer & { readonly counted: boolean }) => {
    assertOpen()
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${T} (
         task_id INTEGER NOT NULL, step TEXT NOT NULL, session TEXT NOT NULL, call_id TEXT NOT NULL, tool TEXT NOT NULL,
         run_session TEXT NOT NULL, operation_id TEXT NOT NULL, allowed INTEGER NOT NULL, counted INTEGER NOT NULL,
         reason TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY (task_id, step)
       )`
    )
    const operationId = call.operationId ?? ""
    // Another operation's answers are spent, except a call still held: only its row can wake it.
    sql.exec(
      `DELETE FROM ${T} WHERE run_session = ? AND operation_id <> ? AND task_id NOT IN (
         SELECT task_id FROM ${T} WHERE step = 'asked' EXCEPT SELECT task_id FROM ${T} WHERE step = 'settled')`,
      call.runSession, operationId
    )
    sql.exec(
      `INSERT OR IGNORE INTO ${T} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      call.taskId, step, call.session, call.callId, call.tool, call.runSession, operationId, allowed ? 1 : 0, counted ? 1 : 0, reason, now()
    )
  }
  const answer: PlanLedger["answer"] = (taskId, step) => {
    if (!exists()) return undefined
    const row = sql.exec(`SELECT allowed, reason FROM ${T} WHERE task_id = ? AND step = ?`, taskId, step).toArray()[0]
    return row === undefined ? undefined : { allowed: row.allowed === 1, reason: String(row.reason) }
  }
  const asked = (where: string, ...bindings: ReadonlyArray<unknown>) =>
    exists() ? sql.exec(`SELECT * FROM ${T} WHERE ${UNSETTLED} AND ${where} ORDER BY task_id`, ...bindings).toArray() : []
  const callOf = (row: Record<string, unknown>): PlannedCall => ({
    taskId: Number(row.task_id),
    session: String(row.session),
    callId: String(row.call_id),
    tool: String(row.tool),
    runSession: String(row.run_session),
    operationId: row.operation_id === "" ? undefined : String(row.operation_id),
  })
  return {
    answer,
    isAsked: (taskId) => asked("task_id = ?", taskId).length > 0,
    counted(call) {
      if (!exists()) return 0
      const row = sql
        .exec(`SELECT count(*) AS n FROM ${T} WHERE run_session = ? AND operation_id = ? AND step = 'settled' AND counted = 1`, call.runSession, call.operationId ?? "")
        .toArray()[0]
      return Number(row?.n ?? 0)
    },
    ask: (call, reason) => insert("asked", call, { allowed: false, reason, counted: false }),
    settle(call, outcome) {
      insert("settled", call, outcome)
      return answer(call.taskId, "settled") ?? outcome
    },
    close(taskId) {
      const row = asked("task_id = ?", taskId)[0]
      if (row !== undefined) insert("settled", callOf(row), { allowed: false, reason: "the call ended", counted: false })
    },
    waiting: () =>
      asked(`NOT EXISTS (SELECT 1 FROM ${T} d WHERE d.task_id = ${T}.task_id AND d.step = 'decided')`).map((row) => {
        const { session, operationId, callId, tool } = callOf(row)
        return { session, operationId, callId, tool, reason: String(row.reason), atMs: Number(row.at_ms) }
      }),
    decide({ session, callId, allowed, reason }) {
      const row = asked("session = ? AND call_id = ?", session, callId).at(-1)
      if (row === undefined) return undefined
      const call = callOf(row)
      const accepted = answer(call.taskId, "decided") === undefined
      if (accepted) insert("decided", call, { allowed, reason: reason ?? (allowed ? "" : "refused"), counted: false })
      return { taskId: call.taskId, accepted }
    },
  }
}
