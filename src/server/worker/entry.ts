import * as Effect from "effect/Effect"
import { GITLEAKS_SHAPES } from "../../core/logger/gitleaks.js"
import { createHeraLogger } from "../../core/logger/logger.js"
import type { HeraLogger } from "../../core/logger/types.js"
import type { HeraDoorWithin } from "../durable-object/door.js"
import { HeraBoundaryDefect, safeDefectFields, sanitizeDefect } from "./defect.js"

/** Where a guarded entry sits, and how it writes its defect line. */
export interface HeraEntrySite {
  readonly service: string
  /** Names the entry on the line: `do.fetch`, `rpc.applyStripeEvent`. A literal, never caller text. */
  readonly entrypoint: string
  /** Writes the line, with the fields it already carries (an org, say). Default: a logger for `service`. */
  readonly logger?: HeraLogger | undefined
  /** The `within` of the `runDoor` body the entry runs in, so the line exports with that door. */
  readonly within?: HeraDoorWithin | undefined
}

/** Writes the one scrubbed line for `defect`; a `HeraBoundaryDefect` was logged where Hera first caught it. */
export function logDefect(site: HeraEntrySite, defect: unknown, event = "hera.entry.defect"): void {
  if (defect instanceof HeraBoundaryDefect) return
  try {
    const logger = site.logger ?? createHeraLogger({ service: site.service, secretShapes: GITLEAKS_SHAPES })
    const line = logger.error(event, { entrypoint: site.entrypoint, ...safeDefectFields(defect) })
    Effect.runSync(site.within === undefined ? line : site.within(line))
  } catch {
    // The line is best effort: a logger that fails must not replace the entry's answer.
  }
}

/**
 * Guards one platform entry that neither `Hera.worker`, `Hera.rpcMethod` nor a Hera Durable Object
 * guards: a `WorkerEntrypoint` method that does raw work, or a Durable Object method that wants its
 * own answer. A throw or a rejection of `run` is logged as `hera.entry.defect` (class name and
 * scrubbed-stack fingerprint only), then `onDefect` answers for it. Without `onDefect` the call
 * rejects with the fixed-message `HeraBoundaryDefect`. `run` starts synchronously.
 *
 * A `HeraBoundaryDefect` was logged where Hera first caught it, so it is not logged again. A throw
 * of `onDefect` is guarded the same way and rejects.
 */
export async function entry<A>(
  site: HeraEntrySite,
  run: () => A | Promise<A>,
  onDefect?: (defect: HeraBoundaryDefect) => A | Promise<A>
): Promise<A> {
  try {
    return await run()
  } catch (defect) {
    const safe = sanitizeDefect(defect)
    logDefect(site, defect)
    if (onDefect === undefined) throw safe
    return entry(site, () => onDefect(safe))
  }
}
