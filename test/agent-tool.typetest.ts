import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { agentTool } from "../src/server/agent/tool/agent-tool.js"

const base = {
  name: "pay",
  description: "Pay an invoice.",
  input: Schema.Struct({ invoice: Schema.String }),
  execute: () => Effect.succeed("paid"),
} as const

agentTool({ ...base, recover: ({ invoice }, { callId }) => Effect.succeed(`${invoice} ${callId}`) })
agentTool({ ...base, replay: "unsafe", recover: () => Effect.succeed("paid") })
agentTool({ ...base, replay: "safe" })
// @ts-expect-error a tool that reruns has nothing to recover
agentTool({ ...base, replay: "safe", recover: () => Effect.succeed("paid") })
