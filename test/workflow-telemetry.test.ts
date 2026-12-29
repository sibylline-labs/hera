import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { Hera } from "../src/server/workflow/index.js"
import { HeraTest } from "../src/testing/index.js"

// admits: integration: an attempt buffered under the run's invocation is lost whenever a long sleep
// evicts the isolate before `run` ends; only the exports show which invocation carried it
it("exports a step attempt while the run is still asleep", async () => {
  const t = HeraTest.telemetry()
  const Flow = Hera.workflow()({
    name: "Fixture.sleeper",
    telemetry: t.telemetry,
    run: (_event, step) =>
      Effect.andThen(
        step.do("work", () => Effect.succeed(1)),
        step.sleep("rest", "30 days")
      ),
  })
  let asleep = () => {}
  const reachedSleep = new Promise<void>((resolve) => (asleep = resolve))
  const native = {
    do: (_name: string, _config: unknown, callback: (ctx: unknown) => Promise<unknown>) => callback({ attempt: 1 }),
    sleep: () => {
      asleep()
      return new Promise<void>(() => {})
    },
  }
  const instance = new Flow({ waitUntil: t.waitUntil } as unknown as ExecutionContext, {})
  void instance.run({ payload: {}, timestamp: new Date(0), instanceId: "i1", workflowName: "w" }, native as never)
  await reachedSleep
  await t.settle()
  const [span, ...rest] = t.spans()
  expect(rest).toEqual([])
  expect(span).toMatchObject({ name: "Fixture.sleeper.step", parentSpanId: undefined })
  expect(span?.attributes).toMatchObject({ "workflow.step": "work", "workflow.instance_id": "i1" })
})
