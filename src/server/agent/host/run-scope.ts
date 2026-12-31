import { AsyncLocalStorage } from "node:async_hooks"
import type { TelemetryCarrier, TelemetryContext } from "@earendil-works/pi-telemetry"

/** Pi's span for one admission. It is a root by design: Pi passes the submitter's context as a link only. */
const SUBMIT_SPAN = "pi.durable.submit"

/**
 * Puts one submission's Pi trace under the run it starts. Pi opens the submission's span on the telemetry
 * context it was opened with and stores that span's carrier on the submission and its tasks, so the run has
 * to be in place there. The async context names it, because two submissions may be in flight at once.
 */
export class RunScope {
  readonly #starting = new AsyncLocalStorage<{ run: TelemetryCarrier | undefined }>()

  /** Runs `submit`; the first admission it makes opens under `run`, and nothing after it does. */
  within<A>(run: TelemetryCarrier | undefined, submit: () => Promise<A>): Promise<A> {
    return this.#starting.run({ run }, submit)
  }

  /** `context` for Pi, reading the run each admission starts. */
  over(context: TelemetryContext | undefined): TelemetryContext | undefined {
    if (context === undefined) return undefined
    const { propagation, metrics } = context
    return {
      ...(propagation === undefined ? {} : { propagation }),
      ...(metrics === undefined ? {} : { metrics }),
      startSpan: (options, callback) => {
        const starting = options.name === SUBMIT_SPAN ? this.#starting.getStore() : undefined
        const run = starting?.run
        if (starting !== undefined) starting.run = undefined
        const parent = run === undefined ? context : (propagation?.extract(run) ?? context)
        return parent.startSpan(options, callback)
      },
    }
  }
}
