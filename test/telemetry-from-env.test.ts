import { inspect } from "node:util"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { HeraTelemetry, telemetryEnvironment, type HeraTelemetryEnv } from "../src/core/telemetry/index.js"

const TOKEN = ["write", "token", "7f3a"].join("-")
const DEPLOYED: HeraTelemetryEnv = {
  ENVIRONMENT: "prod",
  CF_VERSION_METADATA: { id: "v-1" },
  LOGFIRE_BASE_URL: "https://logfire.test/",
  LOGFIRE_WRITE_TOKEN: ` ${TOKEN}\n`,
}

afterEach(() => {
  vi.restoreAllMocks()
})

/** An in-memory OTLP host that keeps each request's URL, headers and body. */
function host(status = 200) {
  const seen: Array<{ readonly url: string; readonly headers: Record<string, string>; readonly body: string }> = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers)), body: String(init?.body) })
    return new Response("{}", { status })
  }) as typeof globalThis.fetch
  return { seen, fetch }
}

async function failOnce(telemetry: ReturnType<ReturnType<typeof HeraTelemetry.fromEnv>>): Promise<void> {
  const pending: Array<Promise<unknown>> = []
  await Effect.runPromise(
    HeraTelemetry.run(telemetry, { name: "x", source: "external", waitUntil: (p) => void pending.push(p) }, Effect.logError("boom"))
  )
  await Promise.all(pending)
}

describe("HeraTelemetry.fromEnv", () => {
  // admits: boundary-io: env strings carry whitespace and trailing slashes that no type rules out
  test("maps the four env values onto the resource and the sink", async () => {
    const { seen, fetch } = host()
    const telemetry = HeraTelemetry.fromEnv({ service: "svc", fetch })(DEPLOYED)
    expect(telemetry.configured).toBe(true)
    expect(seen).toEqual([])
    await failOnce(telemetry)
    expect(seen.map((post) => [post.url, post.headers["authorization"]])).toEqual([["https://logfire.test/v1/logs", TOKEN]])
    for (const value of ["svc", "prod", "v-1"]) expect(seen[0]?.body).toContain(`"stringValue":"${value}"`)
    expect(telemetryEnvironment({ ENVIRONMENT: "  " })).toBe("local")
  })

  // admits: boundary-io: a half-set or mistyped binding must degrade, not throw at the Worker boundary or send the token elsewhere
  test.each([
    ["no token", { LOGFIRE_WRITE_TOKEN: undefined }],
    ["a blank token", { LOGFIRE_WRITE_TOKEN: " \n" }],
    ["no URL", { LOGFIRE_BASE_URL: undefined }],
    ["a blank URL", { LOGFIRE_BASE_URL: "  " }],
    ["a slash-only URL", { LOGFIRE_BASE_URL: " // " }],
    ["a cleartext URL off loopback", { LOGFIRE_BASE_URL: "http://example.com" }],
    ["a token binding that is not a string", { LOGFIRE_WRITE_TOKEN: { get: () => TOKEN } as unknown as string }],
  ])("%s is unconfigured, posts nothing and warns once per isolate", async (_label, change) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const { seen, fetch } = host()
    const read = HeraTelemetry.fromEnv({ service: "svc", fetch })
    const env = { ...DEPLOYED, ...change }
    expect(read(env).configured).toBe(false)
    await failOnce(read(env))
    await failOnce(read({ ...env }))
    expect(seen).toEqual([])
    const lines = warn.mock.calls.map((call) => String(call[0]))
    expect(lines.filter((line) => line.includes("hera.telemetry.unconfigured"))).toHaveLength(1)
    expect(lines.join("\n")).not.toContain(TOKEN)
  })

  // admits: algorithmic: a local run must stay quiet while a half-set one without ENVIRONMENT still warns
  test("with no ENVIRONMENT it is silent only when neither sink value is set", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    await failOnce(HeraTelemetry.fromEnv({ service: "svc" })({}))
    expect(warn).not.toHaveBeenCalled()
    await failOnce(HeraTelemetry.fromEnv({ service: "svc" })({ LOGFIRE_WRITE_TOKEN: TOKEN }))
    expect(warn).toHaveBeenCalledTimes(1)
  })

  // admits: algorithmic: the memo key; reusing an instance across tokens would post one env's data under another's credential
  test("keeps one instance while the values hold, and never reuses it for another token", () => {
    const read = HeraTelemetry.fromEnv({ service: "svc" })
    const first = read(DEPLOYED)
    expect(read({ ...DEPLOYED, CF_VERSION_METADATA: { id: "v-1" } })).toBe(first)
    expect(read({ ...DEPLOYED, LOGFIRE_WRITE_TOKEN: "other" })).not.toBe(first)
  })

  // admits: boundary-io: a rejected export or a rendered instance carrying the credential; string content is runtime data
  test("the token reaches no log line and no rendering of the telemetry", async () => {
    const lines: string[] = []
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map((arg) => inspect(arg)).join(" ")))
    }
    const telemetry = HeraTelemetry.fromEnv({ service: "svc", fetch: host(401).fetch })(DEPLOYED)
    await failOnce(telemetry)
    const rendered = [inspect(telemetry, { depth: 10, showHidden: true }), JSON.stringify(telemetry), ...lines].join("\n")
    expect(rendered).not.toContain(TOKEN)
  })
})
