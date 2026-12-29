import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { request } from "../http/client.js"
import { RateLimitedError } from "../http/errors.js"
import type { ResolvedTelemetryConfig } from "./config.js"
import { callReporter } from "./report.js"
import type { HeraTelemetryExportOutcome, HeraTelemetryExportReport } from "./types.js"

/**
 * POSTs one OTLP/JSON payload through `HeraHttp.request` (whole-exchange timeout, bounded body).
 * Any non-2xx is `rejected`: workerd answers an unreachable host with an HTTP 530, not a throw.
 * The module's one `Effect.runPromise`: `waitUntil` takes a Promise. Never rejects.
 */
export function postOtlp(
  config: ResolvedTelemetryConfig,
  signal: "traces" | "logs",
  body: string
): Promise<HeraTelemetryExportOutcome> {
  const target = config.target
  if (target === undefined) {
    return Promise.resolve("rejected")
  }
  return Effect.runPromise(
    request({
      url: `${target.baseUrl}/v1/${signal}`,
      method: "POST",
      headers: { authorization: Redacted.value(target.token), "content-type": "application/json" },
      body,
      timeoutMs: config.timeoutMs,
      maxBytes: 4096,
      onMaxBytes: "truncate",
      ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
    }).pipe(
      Effect.match({
        onSuccess: (): HeraTelemetryExportOutcome => "sent",
        onFailure: (error): HeraTelemetryExportOutcome =>
          error instanceof RateLimitedError || error.reason === "HttpStatusError" ? "rejected" : "unreachable",
      })
    )
  ).catch((): HeraTelemetryExportOutcome => "unreachable")
}

/**
 * Encodes one signal, posts it and reports its outcome to `onExport` once. A payload that throws while
 * it is encoded is `unserializable` and takes nothing else with it. Never rejects.
 */
export async function exportSignal(
  config: ResolvedTelemetryConfig,
  report: Omit<HeraTelemetryExportReport, "outcome">,
  payload: () => unknown
): Promise<void> {
  let body: string | undefined
  try {
    body = JSON.stringify(payload())
  } catch {
    body = undefined
  }
  const outcome = body === undefined ? "unserializable" : await postOtlp(config, report.signal, body)
  callReporter(config.onExport, { ...report, outcome })
}
