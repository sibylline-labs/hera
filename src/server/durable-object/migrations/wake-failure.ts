import type { HeraLogger } from "../../../core/logger/types.js"
import { sanitizeDefect } from "../../worker/defect.js"
import { logDefect } from "../../worker/entry.js"
import { HeraMigrationError } from "../types.js"

/** Whose wake failed, and where its line goes. */
export interface WakeSite {
  readonly service: string
  readonly logger: HeraLogger
}

/**
 * Logs a failed wake and answers the error its constructor throws. A `HeraMigrationError` is thrown as
 * it is, since SQLite's text is in its `internal` `reason`, which stays in process; anything else
 * becomes a `HeraBoundaryDefect`.
 * The line's `error` keeps the text only under the logger's `errorMessages: "scrubbed"`.
 */
export function wakeFailure(site: WakeSite, defect: unknown): Error {
  const logger = site.logger.child({ error: defect })
  logDefect({ service: site.service, entrypoint: "do.migrations", logger }, defect)
  return defect instanceof HeraMigrationError ? defect : sanitizeDefect(defect)
}
