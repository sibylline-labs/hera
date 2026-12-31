import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import {
  createHeraLogger,
  Hera,
  HeraError,
  HeraMigrationError,
  HeraSqlError,
  SyncTxAsyncViolationError,
  TenantIdentityError,
  type LogEntry,
} from "../src/index"

const TEXT = "UNIQUE constraint failed: seen.member_id, seen.jti"

const STORAGE_ERRORS = [
  { error: new HeraSqlError({ operation: "exec", reason: TEXT }), status: 500, fields: { operation: "exec" } },
  {
    error: new HeraMigrationError({ version: 3, migrationName: "003_seen", reason: TEXT }),
    status: 500,
    fields: { version: 3, migrationName: "003_seen" },
  },
  { error: new SyncTxAsyncViolationError({ operation: "transactSync", reason: TEXT }), status: 500, fields: { operation: "transactSync" } },
  { error: new TenantIdentityError({ reason: TEXT }), status: 400, fields: undefined },
] as const

describe.each(STORAGE_ERRORS)("$error._tag on the wire", ({ error, status, fields }) => {
  const handler = () => Effect.fail(error)

  // admits: integration: a storage error's caught text written by any of the four reply writers; `fields` is a runtime record each one copies
  it("leaves its reason out of every reply and keeps it on the error", async () => {
    const http = await Hera.publicRoute({ name: "Ledger.spend", service: "ledger", handler }).handle(new Request("https://ledger.test/x"))
    const rpc = await Hera.rpcMethod({ name: "spend", service: "ledger", handler })()
    const replies = [
      await http.json(),
      rpc,
      await HeraError.toResponse(error).json(),
      JSON.parse(JSON.stringify(error)),
    ] as ReadonlyArray<Record<string, unknown>>

    expect(http.status).toBe(status)
    for (const reply of replies) {
      expect(JSON.stringify(reply)).not.toContain(TEXT)
      expect(reply).toMatchObject({ status, code: error.code })
      expect(reply["fields"]).toEqual(fields)
    }
    expect(error.reason).toBe(TEXT)
  })
})

describe("a storage error in a log field", () => {
  const written = (options: { readonly errorMessages?: "scrubbed" }, reason: string): LogEntry => {
    const entries: Array<LogEntry> = []
    const logger = createHeraLogger({ service: "ledger", ...options, sink: (_line, entry) => void entries.push(entry) })
    Effect.runSync(logger.error("ledger.spend_failed", { error: new HeraSqlError({ operation: "exec", reason }) }))
    return entries[0]!
  }

  // admits: integration: the operator losing the text on both sides once the reply drops it, a default logger starting to write it, or it skipping the scrubber
  it("writes the reason, scrubbed, only under errorMessages: scrubbed", () => {
    const token = ["ol", "live", "a".repeat(40)].join("_")

    expect(written({ errorMessages: "scrubbed" }, TEXT)["error"]).toMatchObject({ code: "internal_error", internal: { reason: TEXT } })
    expect(JSON.stringify(written({ errorMessages: "scrubbed" }, `near ${token}`))).not.toContain("ol_live")
    expect(JSON.stringify(written({}, TEXT))).not.toContain("seen")
  })
})
