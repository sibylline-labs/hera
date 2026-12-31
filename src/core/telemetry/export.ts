import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import { bearerOrigin } from "../http/bearer-origin.js"
import { request } from "../http/client.js"
import { RateLimitedError } from "../http/errors.js"
import type { ResolvedTelemetryConfig } from "./config.js"
import { callReporter } from "./report.js"
import type { HeraTelemetryExportOutcome, HeraTelemetryExportReport } from "./types.js"

/**
 * POSTs one OTLP/JSON payload through `HeraHttp.request` (whole-exchange timeout, bounded body).
 * Any non-2xx is `rejected`: workerd answers an unreachable host with an HTTP 530, not a throw.
 * A redirect is one, and is never followed: the payload and the token go only to the target. A base
 * that `bearerOrigin` refuses (`http:` off loopback) is `rejected` too, and nothing is sent.
 * The module's one `Effect.runPromise`: `waitUntil` takes a Promise. Never rejects.
 */
export function postOtlp(
  config: ResolvedTelemetryConfig,
  signal: "traces" | "logs",
  body: string
): Promise<HeraTelemetryExportOutcome> {
  const target = config.target
  if (target === undefined || Result.isFailure(bearerOrigin(target.baseUrl))) {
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
      // Never followed: a 307 or 308 would re-post the payload to another host.
      redirect: "manual",
      ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
    }).pipe(
      Effect.match({
        onSuccess: (): HeraTelemetryExportOutcome => "sent",
        onFailure: (error): HeraTelemetryExportOutcome =>
          error instanceof RateLimitedError || error.reason === "HttpStatusError" || error.reason === "RedirectRefused"
            ? "rejected"
            : "unreachable",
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
