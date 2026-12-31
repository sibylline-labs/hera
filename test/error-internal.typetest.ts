import * as Schema from "effect/Schema"
import { HeraError } from "../src/index"

const fields = { reason: Schema.String, retryAfter: Schema.Number, retryable: Schema.Boolean }

HeraError.define("InternalOk", { code: "internal_error", fields, internal: ["reason"] })

// @ts-expect-error a name that is no declared field would leave the real one on the wire
HeraError.define("InternalMisspelled", { code: "internal_error", fields, internal: ["reasn"] })

// @ts-expect-error `retryAfter` fills the reply's own `retry_after`, so it cannot stay in process
HeraError.define("InternalRetryAfter", { code: "internal_error", fields, internal: ["retryAfter"] })

// @ts-expect-error a queue or a workflow step would stop reading the retry hint
HeraError.define("InternalRetryable", { code: "internal_error", fields, internal: ["retryable"] })

const wide: Schema.Struct.Fields = fields

// @ts-expect-error a widened `fields` has no names to check, so it takes no `internal`
HeraError.define("InternalWide", { code: "internal_error", fields: wide, internal: ["retryAfter"] })

const codes = HeraError.codes("ledger", { ledger_closed: { status: 409 } })

// @ts-expect-error a registry's `define` holds the same rule
codes.define("InternalRegistry", { code: "ledger_closed", fields, internal: ["retryable"] })
