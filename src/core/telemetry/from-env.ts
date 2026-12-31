import * as Equal from "effect/Equal"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import { bearerOrigin } from "../http/bearer-origin.js"
import { normalizeBaseUrl } from "./config.js"
import { NOOP_INVOCATION } from "./invocation.js"
import type { HeraTelemetry, HeraTelemetryConfig } from "./types.js"

/** The env members a Worker's telemetry reads. A blank value counts as unset. */
export interface HeraTelemetryEnv {
  /** `deployment.environment.name`; unset reads `"local"`. */
  readonly ENVIRONMENT?: string | undefined
  /** The Worker's version metadata binding; its `id` is `service.version`. */
  readonly CF_VERSION_METADATA?: { readonly id?: string | undefined } | undefined
  readonly LOGFIRE_BASE_URL?: string | undefined
  readonly LOGFIRE_WRITE_TOKEN?: string | undefined
}

/** Everything `HeraTelemetry.make` takes that the env does not say. */
export type HeraTelemetryEnvOptions = Omit<HeraTelemetryConfig, "environment" | "version" | "sink">

const LOCAL_ENVIRONMENT = "local"

/** A binding of another type (a secret store handle, say) counts as unset rather than throwing. */
function present(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : ""
  return trimmed === "" ? undefined : trimmed
}

/** `deployment.environment.name` for `env`: its trimmed `ENVIRONMENT`, else `"local"`. */
export function telemetryEnvironment(env: Pick<HeraTelemetryEnv, "ENVIRONMENT">): string {
  return present(env.ENVIRONMENT) ?? LOCAL_ENVIRONMENT
}

/** What one env says, normalized. The token stays `Redacted` for as long as the memo holds it. */
interface EnvReading {
  readonly environment: string | undefined
  readonly version: string | undefined
  readonly baseUrl: string | undefined
  readonly token: Redacted.Redacted<string> | undefined
}

function read(env: HeraTelemetryEnv): EnvReading {
  const token = present(env.LOGFIRE_WRITE_TOKEN)
  return {
    environment: present(env.ENVIRONMENT),
    version: present(env.CF_VERSION_METADATA?.id),
    baseUrl: present(normalizeBaseUrl(present(env.LOGFIRE_BASE_URL))),
    token: token === undefined ? undefined : Redacted.make(token),
  }
}

/** Tokens compare inside their `Redacted` envelopes: the raw value is never read here. */
function same(a: EnvReading, b: EnvReading): boolean {
  return (
    a.environment === b.environment &&
    a.version === b.version &&
    a.baseUrl === b.baseUrl &&
    Equal.equals(a.token, b.token)
  )
}

function build(
  options: HeraTelemetryEnvOptions,
  make: (config: HeraTelemetryConfig) => HeraTelemetry,
  reading: EnvReading
): HeraTelemetry {
  const { baseUrl, token } = reading
  // A local run names no environment and no sink: it stays silent. A half-set sink still warns.
  if (reading.environment === undefined && baseUrl === undefined && token === undefined) {
    return { service: options.service, configured: false, begin: () => NOOP_INVOCATION }
  }
  return make({
    ...options,
    environment: reading.environment ?? LOCAL_ENVIRONMENT,
    version: reading.version,
    // A token without its URL, or with one a bearer may not go to, is never sent anywhere, and never
    // throws where a request is served. Unconfigured keeps the logs on the console.
    sink:
      baseUrl !== undefined && token !== undefined && Result.isSuccess(bearerOrigin(baseUrl))
        ? { baseUrl, token }
        : {},
  })
}

/**
 * The memoised reader behind `HeraTelemetry.fromEnv`. It keeps the last instance and compares the
 * env's values, not the env object, so a copied env neither rebuilds nor warns again, and an env
 * with another token never gets this one's instance.
 */
export function makeFromEnv(
  options: HeraTelemetryEnvOptions,
  make: (config: HeraTelemetryConfig) => HeraTelemetry
): (env: HeraTelemetryEnv) => HeraTelemetry {
  let last: { readonly reading: EnvReading; readonly telemetry: HeraTelemetry } | undefined
  return (env) => {
    const reading = read(env)
    if (last === undefined || !same(last.reading, reading)) {
      last = { reading, telemetry: build(options, make, reading) }
    }
    return last.telemetry
  }
}
