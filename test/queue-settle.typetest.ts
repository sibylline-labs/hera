// Compile-time checks for `Hera.queueConsumer({ settle })`: each mode's handler parameters are typed
// from `schema` with no annotation, and a mode refuses the other mode's fields.
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Hera, type HeraQueueConsumer, type HeraQueueUnitConsumer } from "../src/index.js"

const Item = Schema.Struct({ org: Schema.String, count: Schema.Number })
interface Env {
  readonly BUCKET: string
}

// --- Positive cases (no parameter annotation but `env`) ---

export const perMessage: HeraQueueUnitConsumer<Env> = Hera.queueConsumer({
  name: "items.message",
  schema: Item,
  settle: "message",
  retryDelaySeconds: (attempts) => 30 * 2 ** (attempts - 1),
  onInvalid: (message, _env: Env) => Effect.sync(() => void message.issues),
  handler: Hera.fn("items.message")(function* (message, env: Env) {
    const count: number = message.body.count
    // @ts-expect-error message is HeraQueueMessage<{ org, count }>, never any
    const bad: string = message.body.count
    return yield* Effect.sync(() => void [count, bad, env.BUCKET])
  }),
})

export const perGroup = Hera.queueConsumer({
  name: "items.group",
  schema: Item,
  settle: "group",
  groupBy: (message) => message.body.org,
  handler: Hera.fn("items.group")(function* (group, env: Env) {
    const counts: ReadonlyArray<number> = group.messages.map((m) => m.body.count)
    return yield* Effect.sync(() => void [counts, group.key, env.BUCKET])
  }),
})

export const arrow = Hera.queueConsumer({
  name: "items.arrow",
  schema: Item,
  settle: "group",
  groupBy: ({ body }) => body.org,
  handler: (group) => Effect.sync(() => void group.messages.map((m) => m.body.count.toFixed())),
})

export const wholeBatch: HeraQueueConsumer<Env> = Hera.queueConsumer({
  name: "items.batch",
  schema: Item,
  settle: "batch",
  handler: (batch, env: Env) => Effect.sync(() => void [batch.messages[0]?.body.count, env.BUCKET]),
})

// `Env` comes from the handler's own annotation, and may be given first as a type argument.
export const inferredEnv: HeraQueueUnitConsumer<Env> = perGroup
export const explicitEnv = Hera.queueConsumer<Env>({
  name: "items.env",
  settle: "message",
  handler: (message, env) => Effect.sync(() => void [message.attempts.toFixed(), env.BUCKET]),
})

// A Workers batch is settleable as it is.
export const queue = (batch: MessageBatch<unknown>, env: Env) => perMessage(batch, env)

// --- Negative cases ---

export const noKey = Hera.queueConsumer({
  name: "items.nokey",
  schema: Item,
  // @ts-expect-error `settle: "group"` needs `groupBy`
  settle: "group",
  handler: () => Effect.void,
})

export const unsettleable = () =>
  // @ts-expect-error a unit consumer needs messages with `ack` and `retry`
  perMessage({ queue: "q", messages: [{ id: "a", timestamp: new Date(0), attempts: 1, body: 1 }], ackAll() {}, retryAll() {} }, { BUCKET: "b" })
