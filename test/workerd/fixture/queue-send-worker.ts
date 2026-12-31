import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { queueConsumer, queueSend } from "../../../src/server/queue/index"

const Note = Schema.Struct({ id: Schema.String, text: Schema.String })

const received: Array<{ readonly id: string; readonly length: number; readonly traced: boolean }> = []

interface Env {
  readonly NOTES: Queue
}

const consume = queueConsumer({
  name: "Notes.consume",
  schema: Note,
  handler: (batch) =>
    Effect.sync(() => {
      for (const { body, traceparent } of batch.messages) {
        received.push({ id: body.id, length: body.text.length, traced: traceparent !== undefined })
      }
    }),
})

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === "/state") return Response.json(received)
    const { id, length, trace } = (await request.json()) as { id: string; length: number; trace: boolean }
    const exit = await Effect.runPromiseExit(
      queueSend(env.NOTES, Note, { id, text: "x".repeat(length) }, { trace }).pipe(Effect.withSpan("produce"))
    )
    return new Response(Exit.isSuccess(exit) ? "sent" : (Cause.squash(exit.cause) as { code: string }).code)
  },
  queue: (batch: MessageBatch, env: Env) => consume(batch, env),
}
