import { isThenable } from "../fn/callback-result.js"

/** Calls a consumer's `onExport` once. Its failure, thrown or rejected, is contained: a report is not worth an export or a caller. */
export function callReporter<R>(onExport: ((report: R) => void) | undefined, report: R): void {
  try {
    const returned: unknown = onExport?.(report)
    if (isThenable(returned)) Promise.resolve(returned).catch(() => undefined)
  } catch {
    // The reporter is the only channel a failure has; there is nowhere to send its own.
  }
}
