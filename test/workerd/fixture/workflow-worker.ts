import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraError } from "../../../src/core/errors/index.js"
import { Hera } from "../../../src/server/workflow/index.js"

interface Env {
  readonly FLOW: Workflow<{ readonly scenario: string; readonly filler?: string }>
}

/** What ran, per instance. It lives in the isolate, so a body the engine ran twice shows twice. */
const ran = new Map<string, Array<string>>()
const note = (id: string, line: string) => Effect.sync(() => void ran.set(id, [...(ran.get(id) ?? []), line]))

const once = { retries: { limit: 1, delay: 1, backoff: "constant" } } as const

export class Flow extends Hera.workflow<Env>()({
  name: "Fixture.flow",
  payload: Schema.Struct({ scenario: Schema.String }),
  run: Hera.fn("Fixture.flow")(function* ({ instanceId: id, payload }, step) {
    yield* note(id, "run")
    const attempt = (name: string, error: () => HeraError) =>
      step.do(name, (ctx) => Effect.andThen(note(id, `${name} ${ctx.attempt}`), Effect.suspend(() => Effect.fail(error()))), {
        config: once,
      })
    const caught = <A>(effect: Effect.Effect<A, { readonly reason: string }>) =>
      Effect.catch(effect, ({ reason }) => Effect.succeed(reason))
    switch (payload.scenario) {
      case "replay": {
        const drawn = yield* step.do("draw", () => Effect.andThen(note(id, "draw"), Effect.sync(() => Math.random())))
        const { payload: go } = yield* Effect.catch(
          step.waitForEvent("go", { type: "go", timeout: "1 minute", schema: Schema.Struct({ n: Schema.Number }) }),
          // Catches every step failure. A pause must still get past it.
          (error) => Effect.andThen(note(id, `caught ${error.reason}`), Effect.succeed({ payload: { n: -1 } }))
        )
        return { drawn, n: go.n }
      }
      case "failures":
        return [
          yield* caught(attempt("refusal", () => HeraError.forbidden())),
          yield* caught(attempt("marked", () => Hera.nonRetryable(HeraError.badGateway()))),
          yield* caught(attempt("transient", () => HeraError.badGateway())),
        ]
      case "rollback":
        yield* step.do("reserve", () => Effect.succeed("r1"), {
          rollback: ({ error, output }) => note(id, `undo reserve ${output} ${error.reason}`),
        })
        return yield* step.do("charge", (ctx) => Effect.andThen(note(id, `charge ${ctx.attempt}`), Effect.fail(HeraError.forbidden())), {
          config: once,
          rollback: ({ output }) => note(id, `undo charge ${output}`),
        })
      case "defect":
        return yield* step.do("boom", () => Effect.die(new Error("password=hunter2")), { config: once })
      case "guards":
        return [
          yield* caught(step.do("big", (ctx) => Effect.as(note(id, `big ${ctx.attempt}`), "x".repeat(1_048_577)), { config: once })),
          yield* caught(step.do("error", () => Effect.succeed({ cause: new Error("m") }), { config: once })),
          yield* caught(step.waitForEvent("dotted", { type: "a.b:c", timeout: "1 minute" })),
          yield* caught(step.waitForEvent("event", { type: "go", timeout: "1 minute" })),
          yield* caught(step.waitForEvent("late", { type: "never", timeout: 1000 })),
        ]
      default:
        return undefined
    }
  }),
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const id = url.searchParams.get("id") ?? ""
    const op = url.pathname.slice(1)
    if (op === "create") {
      const filler = "x".repeat(Number(url.searchParams.get("filler") ?? 0))
      await env.FLOW.create({ id, params: { scenario: url.searchParams.get("scenario") ?? "", filler } })
      return Response.json({})
    }
    const instance = await env.FLOW.get(id)
    if (op === "send") await instance.sendEvent({ type: "go", payload: await request.json() })
    if (op === "pause") await instance.pause()
    if (op === "resume") await instance.resume()
    const { error, output, status } = await instance.status()
    return Response.json({ status, output, error: error?.message, ran: ran.get(id) ?? [] })
  },
} satisfies ExportedHandler<Env>
