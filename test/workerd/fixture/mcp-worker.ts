import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Tool, Toolkit } from "effect/ai"
import { HeraMcp } from "../../../src/server/mcp/index.js"

// One tool that reports the SHA-256 of the body bytes it was handed, served sessionless on workerd.
const Digest = Tool.make("digest", {
  description: "Hashes the HTTP request body as received",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({ digest: Schema.String }),
  failure: HeraMcp.ToolRefusal,
  dependencies: [HeraMcp.Call],
})
const tools = Toolkit.make(Digest)
const handlers = tools.toLayer({
  digest: () =>
    Effect.gen(function* () {
      const { request } = yield* HeraMcp.Call
      const hash = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", request.body ?? new ArrayBuffer(0)))
      return { digest: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("") }
    }),
})
const handle = HeraMcp.serve({ name: "workerd-mcp", version: "1", tools, handlers })

export default { fetch: (request: Request) => handle(request) }
