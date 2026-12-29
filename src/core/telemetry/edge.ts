import { parseTraceparent } from "./traceparent.js"
import { DEFAULT_HEAD_RATE, type HeraTelemetrySource } from "./types.js"

/** The trace context a public edge gives one request: its own hop, which a downstream span runs under. */
export interface HeraEdgeTraceContext {
  readonly traceId: string
  readonly spanId: string
  /** The edge's own head-sampling decision, never a caller's. */
  readonly sampled: boolean
  /** The trusted caller's span; absent for a fresh root. Its sampled flag is left out on purpose. */
  readonly parent?: { readonly traceId: string; readonly spanId: string } | undefined
}

/** `bytes` random bytes as lowercase hex, drawn again when all zero: W3C calls such an id invalid. */
function randomHex(bytes: number): string {
  for (;;) {
    const drawn = crypto.getRandomValues(new Uint8Array(bytes))
    if (drawn.some((byte) => byte !== 0)) {
      return Array.from(drawn, (byte) => byte.toString(16).padStart(2, "0")).join("")
    }
  }
}

/**
 * The one funnel a public edge takes its trace context from. `"external"` never reads `traceparent`,
 * so an outside caller cannot pick the trace id. `"internal"` (a trusted binding) keeps a valid
 * parent's trace id; anything malformed is a fresh root. `sampled` is always `random() < headRate`,
 * so no caller, trusted or not, can force it. Where the edge follows a trusted caller's flag, use
 * `resolveTraceContext`.
 */
export function resolveEdgeTraceContext(options: {
  readonly source: HeraTelemetrySource
  /** The inbound W3C `traceparent`; read only for `source: "internal"`. */
  readonly traceparent: string | null | undefined
  /** Default `DEFAULT_HEAD_RATE` (`0.01`). */
  readonly headRate?: number | undefined
  readonly random?: (() => number) | undefined
}): HeraEdgeTraceContext {
  const parent = options.source === "internal" ? parseTraceparent(options.traceparent) : undefined
  return {
    traceId: parent?.traceId ?? randomHex(16),
    spanId: randomHex(8),
    sampled: (options.random ?? Math.random)() < (options.headRate ?? DEFAULT_HEAD_RATE),
    ...(parent !== undefined ? { parent: { traceId: parent.traceId, spanId: parent.spanId } } : {}),
  }
}

/** The W3C `traceparent` a downstream hop of `context` parents under. */
export function traceparentOf(context: Pick<HeraEdgeTraceContext, "traceId" | "spanId" | "sampled">): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`
}
