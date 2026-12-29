import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { createHeraLogger, type LogEntry } from "../../../src/core/logger/index.js"
import { HeraError } from "../../../src/core/errors/index.js"
import { queueConsumer } from "../../../src/server/queue/index.js"

interface Env {
  readonly GROUPS: Queue
  readonly MESSAGES: Queue
}

const Event = Schema.Struct({ id: Schema.String, org: Schema.String })

/** Every delivery the runtime made, as `queue id#attempt`, whatever the consumer did with it. */
const deliveries: Array<string> = []
const lines: Array<LogEntry> = []
const logger = createHeraLogger({ service: "settle", sink: (_line, entry) => void lines.push(entry) })
const unavailable = HeraError.serviceUnavailable("put failed", { fields: { retryable: true } })

// The failures below hold on a message's first delivery only, so its redelivery lands.
const groups = queueConsumer({
  name: "Settle.groups",
  schema: Event,
  logger,
  settle: "group",
  groupBy: (message) => message.body.org,
  retryDelaySeconds: 1,
  onInvalid: () => Effect.void,
  handler: (group) =>
    group.key === "down" && group.messages[0]?.attempts === 1 ? Effect.fail(unavailable) : Effect.void,
})

const messages = queueConsumer({
  name: "Settle.messages",
  schema: Event,
  logger,
  settle: "message",
  handler: ({ attempts, body }) => {
    if (attempts > 1) return Effect.void
    if (body.id === "defect") return Effect.die(new TypeError("boom"))
    // Ends the fiber the handler runs in, which no `Effect.exit` around it can catch.
    if (body.id === "stop") {
      return Effect.withFiber((fiber) => Effect.sync(() => fiber.interruptUnsafe()).pipe(Effect.andThen(Effect.never)))
    }
    return Effect.void
  },
})

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === "/groups" || pathname === "/messages") {
      const bodies = await request.json<ReadonlyArray<unknown>>()
      await (pathname === "/groups" ? env.GROUPS : env.MESSAGES).sendBatch(bodies.map((body) => ({ body })))
    }
    return Response.json({ deliveries, slugs: lines.map((line) => line.msg) })
  },
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      deliveries.push(`${(message.body as { readonly id: string }).id}#${message.attempts}`)
    }
    await (batch.queue === "groups" ? groups : messages)(batch, env)
  },
}
