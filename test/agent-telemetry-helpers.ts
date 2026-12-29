import { HeraAgentTelemetry, type HeraAgentTelemetryOptions, type HeraExportReport } from "../src/server/agent/telemetry/index.js"
import { type CapturedOtlpSpan, makeTestTelemetry } from "../src/testing/telemetry/index.js"

export interface Rig {
  readonly telemetry: HeraAgentTelemetry
  /** Every OTLP body posted so far, as JSON text. */
  readonly bodies: string[]
  readonly reports: HeraExportReport[]
  readonly settle: () => Promise<void>
  readonly spans: () => ReadonlyArray<CapturedOtlpSpan>
}

/** A telemetry instance posting to `HeraTest.telemetry`'s in-memory sink; `status` is the sink's answer. */
export function rig(options: Partial<HeraAgentTelemetryOptions> & { status?: number } = {}): Rig {
  const { status = 200, ...rest } = options
  const reports: HeraExportReport[] = []
  const capture = makeTestTelemetry({ status })
  const telemetry = HeraAgentTelemetry.make({
    service: "test-agents",
    environment: "test",
    tenant: "org-1",
    sink: capture.sink,
    waitUntil: capture.waitUntil,
    fetch: capture.fetch,
    onExport: (report) => reports.push(report),
    ...rest,
  })
  return {
    telemetry,
    get bodies() {
      return capture.posts.map((post) => JSON.stringify(post.body))
    },
    reports,
    settle: capture.settle,
    spans: capture.spans,
  }
}
