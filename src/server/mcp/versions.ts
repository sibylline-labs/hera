/**
 * The MCP protocol versions the sessionless server speaks.
 *
 * Invariants:
 *  - `CURRENT_VERSION` is the only version Effect's request-scoped server answers.
 *  - The older versions make the session optional, so their handshake has a fixed answer and every
 *    other message can be restated as a self-contained request of the current version.
 */
import * as Schema from "effect/Schema"

export const CURRENT_VERSION = "2026-07-28"

export const OLDER_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const

export const isOlderVersion = Schema.is(Schema.Literals(OLDER_VERSIONS))
