import { Redacted } from "effect"
import * as Effect from "effect/Effect"
import { createHeraLogger, HeraFlags, type LogEntry } from "../../../src/index.js"

interface Env {
  readonly LOGFIRE_READ_TOKEN: string
}

// Reads one flag for `?org=` through HeraFlags.ofrep on workerd, and answers the value with the
// warn lines the read wrote. `&again=1` reads twice through one reader, the second time past its TTL.
// The reader is built per request: no module state.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const params = new URL(request.url).searchParams
    const org = params.get("org") ?? ""
    const again = params.has("again")
    const lines: LogEntry[] = []
    const logger = createHeraLogger({ service: "workerd-flags", sink: (_line, entry) => lines.push(entry) })
    const flags = HeraFlags.ofrep({
      token: Redacted.make(env.LOGFIRE_READ_TOKEN),
      base: "https://logfire.test",
      timeoutMs: 250,
      ...(again ? { ttlMs: 1 } : {}),
    })
    const read = flags.bool("hera_ofrep_probe", { targetingKey: org }, false)
    const value = await Effect.runPromise(
      (again ? read.pipe(Effect.andThen(Effect.sleep("20 millis")), Effect.andThen(read)) : read).pipe(
        Effect.provide(logger.layer)
      )
    )
    return Response.json({ value, warns: lines.filter((l) => l.level === "warn") })
  },
} satisfies ExportedHandler<Env>
