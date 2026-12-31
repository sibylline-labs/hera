import type { TelemetryCarrier } from "@earendil-works/pi-telemetry"
import { randomHexId } from "../../../core/crypto/random-id.js"
import { parseTraceparent, SPAN_ID } from "../../../core/telemetry/traceparent.js"

export const CONVERSATION_KEY = "hera.conv"
/**
 * The span a child of the carried span parents under: the nearest span sure to export (empty for
 * none). Pi stores carriers (a task's `trace`) and reads them back in a later isolate, which cannot
 * tell whether the carried span, or a phase above it, was dropped.
 */
export const EXPORT_PARENT_KEY = "hera.ep"
/** The span id of the started run the carried span belongs to: the id its `invoke_agent` span ends with. */
export const RUN_KEY = "hera.run"
/** The span that run parents under; absent at a root. */
export const RUN_PARENT_KEY = "hera.rp"

/** A run started before its span is emitted: the span's id, and its parent's. The trace is the carrier's. */
export interface RunSpan {
  readonly spanId: string
  readonly parentSpanId: string | undefined
}

/**
 * A position in a trace: the trace to join, the span to parent under (none at a root), the nearest
 * span sure to export (what a carrier names), the conversation id to carry and the started run, if any.
 */
export interface Scope {
  readonly parent: { readonly traceId: string; readonly spanId: string | undefined } | undefined
  readonly exported: string | undefined
  readonly conv: string | undefined
  readonly run: RunSpan | undefined
}

export const ROOT_SCOPE: Scope = { parent: undefined, exported: undefined, conv: undefined, run: undefined }

/** The W3C `traceparent` of a span, written by hand so no propagator is needed, with what its scope carries beside it. */
export function injectCarrier(
  span: { readonly traceId: string; readonly spanId: string },
  { exported, conv, run }: Omit<Scope, "parent">
): TelemetryCarrier {
  const carrier: TelemetryCarrier = { traceparent: `00-${span.traceId}-${span.spanId}-01`, [EXPORT_PARENT_KEY]: exported ?? "" }
  if (conv !== undefined) carrier[CONVERSATION_KEY] = conv
  if (run !== undefined) carrier[RUN_KEY] = run.spanId
  if (run?.parentSpanId !== undefined) carrier[RUN_PARENT_KEY] = run.parentSpanId
  return carrier
}

/** The carrier of a run that starts now, under `parent` when there is one: its span id is minted here. */
export function mintRunCarrier(parent: Scope | undefined): TelemetryCarrier {
  const run: RunSpan = { spanId: randomHexId(8), parentSpanId: parent?.parent?.spanId }
  const traceId = parent?.parent?.traceId ?? randomHexId(16)
  return injectCarrier({ traceId, spanId: run.spanId }, { exported: run.spanId, conv: undefined, run })
}

const spanIdAt = (carrier: TelemetryCarrier | undefined, key: string): string | undefined => {
  const value = carrier?.[key]
  return value !== undefined && SPAN_ID.test(value) ? value : undefined
}

/**
 * The scope a carrier names, or `undefined` for an absent or malformed one (the root then applies).
 * A carrier Hera wrote parents under its export parent; any other carrier (a caller's own span)
 * parents under the span it names.
 */
export function extractCarrier(carrier: TelemetryCarrier | undefined): Scope | undefined {
  const remote = parseTraceparent(carrier?.["traceparent"])
  if (remote === undefined) return undefined
  const spanId = carrier?.[EXPORT_PARENT_KEY] === undefined ? remote.spanId : spanIdAt(carrier, EXPORT_PARENT_KEY)
  const runId = spanIdAt(carrier, RUN_KEY)
  return {
    parent: { traceId: remote.traceId, spanId },
    exported: spanId,
    conv: carrier?.[CONVERSATION_KEY],
    run: runId === undefined ? undefined : { spanId: runId, parentSpanId: spanIdAt(carrier, RUN_PARENT_KEY) },
  }
}
