import { Redacted } from "effect"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraConfig } from "../../../src/index.js"

interface Env {
  readonly LOGFIRE_READ_TOKEN: string
}

// Reads one managed variable through HeraConfig.managedVariables on workerd and answers the reading.
// The reader is built per request: no module state.
export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    const variables = HeraConfig.managedVariables({
      token: Redacted.make(env.LOGFIRE_READ_TOKEN),
      base: "https://logfire.test",
    })
    return Response.json(await Effect.runPromise(variables.get("hera_probe", Schema.Boolean, false)))
  },
} satisfies ExportedHandler<Env>
