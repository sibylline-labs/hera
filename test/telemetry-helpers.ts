import { HeraTest } from "../src/testing/index.js"
import type { HeraTestTelemetryOptions } from "../src/testing/telemetry/index.js"

/** `HeraTest.telemetry` at the 1% head rate with a fixed draw, so an invocation is unsampled unless a test says otherwise. */
export function makeTelemetryHarness(overrides: HeraTestTelemetryOptions = {}) {
  return HeraTest.telemetry({
    service: "svc",
    version: "v1",
    random: () => 0.5,
    ...overrides,
    sampling: { headRate: 0.01, ...overrides.sampling },
  })
}
