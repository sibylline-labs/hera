// `Hera.workflow` as a consumer Worker sees it: the payload, the event and a step's result are
// inferred, and each `@ts-expect-error` is a call that would lose a failure or read a wrong type.
import { HeraError } from "@sibylline-labs/hera/errors"
import { Hera, type HeraWorkflowStepError } from "@sibylline-labs/hera/workflow"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

interface Env {
  readonly LABEL: string
}

const Order = Schema.Struct({ sku: Schema.String })
const Approval = Schema.Struct({ approved: Schema.Boolean })

export class OrderWorkflow extends Hera.workflow<Env>()({
  name: "Orders.fulfil",
  payload: Order,
  run: Hera.fn("Orders.fulfil")(function* (event, step, env) {
    const sku: string = event.payload.sku
    const label: string = env.LABEL
    const hold = yield* step.do("hold", () => Effect.succeed({ id: `${label}-${sku}` }), {
      config: { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } },
      rollback: ({ output }) => Effect.sync(() => void output?.id),
    })
    const { payload } = yield* step.waitForEvent("approval", { type: "approval", schema: Approval, timeout: "1 day" })
    const approved: boolean = payload.approved
    // @ts-expect-error: the payload is the schema's type, never any
    const wrong: string = payload.approved
    void wrong
    if (!approved) return yield* Hera.nonRetryable(HeraError.forbidden())
    return hold.id
  }),
}) {}

export const recovers = Hera.workflow<Env>()({
  name: "Orders.recover",
  run: (_event, step) =>
    step.do("charge", () => Effect.fail(HeraError.badGateway())).pipe(
      Effect.catch((error: HeraWorkflowStepError) => Effect.succeed(error.reason))
    ),
})

export const untyped = Hera.workflow<Env>()({
  name: "Orders.untyped",
  // @ts-expect-error: a step body fails through a Hera error, so its code survives a replay
  run: (_event, step) => step.do("charge", () => Effect.fail(new Error("lost"))),
})
