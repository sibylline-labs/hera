import * as Effect from "effect/Effect"
import { HeraError } from "../../../../src/core/errors/index.js"
import type { HeraWorkflowStep } from "../../../../src/server/workflow/index.js"
import { append } from "./journal.js"

export interface Params {
  readonly scenario: string
  readonly seconds?: number | undefined
  /** Sleep before the wait, so a signal can be sent ahead of it. */
  readonly early?: boolean | undefined
  readonly decline?: boolean | undefined
  readonly abandon?: boolean | undefined
  /** The instance a child reports to. */
  readonly parent?: string | undefined
}

export interface Env {
  readonly FLOW: Workflow<Params>
}

export interface Run {
  readonly id: string
  readonly params: Params
  readonly step: HeraWorkflowStep
  readonly env: Env
}

export const attempts = (limit: number) => ({ retries: { limit, delay: 1, backoff: "constant" as const } })
export const note = (run: Run, name: string, entry = name) => run.step.do(name, () => append(run.id, entry))
export const approval = (run: Run) =>
  Effect.map(run.step.waitForEvent("approval", { type: "approve", timeout: "1 minute" }), ({ payload }) => String(payload))

/** Sends the parent how its child ended. Call it from a step or a rollback: it is an outside effect. */
export const tell = (run: Run, outcome: string) =>
  run.params.parent === undefined
    ? Effect.void
    : Effect.promise(async () => {
        const parent = await run.env.FLOW.get(run.params.parent!)
        await parent.sendEvent({ type: "child", payload: outcome })
      })

export const report = (run: Run, outcome: string) =>
  run.params.parent === undefined ? Effect.void : run.step.do("report", () => tell(run, outcome))

/** Starts `<id>-child` and waits for what it reports. */
export const child = (run: Run, params: Params) =>
  Effect.gen(function* () {
    yield* run.step.do("spawn", () =>
      Effect.promise(async () => void (await run.env.FLOW.create({ id: `${run.id}-child`, params: { ...params, parent: run.id } })))
    )
    const { payload } = yield* run.step.waitForEvent("child", { type: "child", timeout: "1 minute" })
    return String(payload)
  })

export const reserve = (run: Run, onRelease: (reason: string) => Effect.Effect<void> = () => Effect.void) =>
  run.step.do("reserve", () => append(run.id, "reserve"), {
    rollback: ({ error }) => Effect.andThen(append(run.id, "release"), onRelease(error.reason)),
  })

export const declined = (run: Run) =>
  run.step.do("charge", () => Effect.andThen(append(run.id, "declined"), Effect.fail(HeraError.forbidden())), {
    config: attempts(0),
  })
