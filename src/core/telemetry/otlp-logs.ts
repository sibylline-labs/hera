import type { ScrubRules } from "../logger/types.js"
import { type OtlpKeyValue, toAnyValue, toAttributes, unixNano } from "./otlp-values.js"
import { SPAN_ID, TRACE_ID } from "./traceparent.js"
import type { CapturedLogRecord, HeraTelemetryLevel } from "./types.js"

const SEVERITY: Readonly<Record<HeraTelemetryLevel, readonly [number, string]>> = {
  debug: [5, "DEBUG"],
  info: [9, "INFO"],
  warn: [13, "WARN"],
  error: [17, "ERROR"],
}


/** An OTLP/JSON `ExportLogsServiceRequest` for `records`, every string scrubbed again on the way out. */
export function buildLogsRequest(
  resource: ReadonlyArray<OtlpKeyValue>,
  records: ReadonlyArray<CapturedLogRecord>,
  rules: ScrubRules
): unknown {
  return {
    resourceLogs: [
      {
        resource: { attributes: resource },
        scopeLogs: [
          {
            scope: { name: "@sibylline-labs/hera" },
            logRecords: records.map((record) => {
              const [severityNumber, severityText] = SEVERITY[record.level]
              const time = unixNano(record.timeMs)
              return {
                timeUnixNano: time,
                observedTimeUnixNano: time,
                severityNumber,
                severityText,
                body: toAnyValue(record.body, rules) ?? { stringValue: "" },
                attributes: toAttributes(record.attributes, rules),
                ...(record.traceId !== undefined && TRACE_ID.test(record.traceId) ? { traceId: record.traceId } : {}),
                ...(record.spanId !== undefined && SPAN_ID.test(record.spanId) ? { spanId: record.spanId } : {}),
              }
            }),
          },
        ],
      },
    ],
  }
}
