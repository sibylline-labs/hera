import * as Effect from "effect/Effect"
import { HeraError } from "../../../../src/core/errors/index.js"
import { append } from "./journal.js"
import { approval, attempts, child, declined, note, report, reserve, tell, type Run } from "./scenarios.js"

/** Fails its first step once and waits to be resumed: what a suspended run is on this engine. */
const suspends = (run: Run) =>
  Effect.gen(function* () {
    yield* reserve(run)
    const flaky = (name: string, dies: boolean) =>
      run.step.do(name, () => Effect.andThen(append(run.id, "attempt"), dies ? Effect.die("boom") : Effect.void), {
        config: attempts(0),
      })
    yield* Effect.catch(flaky("flaky", true), () =>
      Effect.andThen(run.step.waitForEvent("resume", { type: "resume", timeout: "1 minute" }), flaky("flaky-resumed", false))
    )
    return "resumed"
  })

export const flows: Record<string, (run: Run) => Effect.Effect<unknown, HeraError | Effect.Error<ReturnType<Run["step"]["do"]>>>> = {
  greet: (run) =>
    Effect.gen(function* () {
      yield* note(run, "greet")
      yield* note(run, "log")
      yield* report(run, "hello child")
      return "hello world"
    }),
  nap: (run) =>
    Effect.gen(function* () {
      yield* note(run, "before")
      yield* run.step.sleep("nap", `${run.params.seconds!} seconds`)
      yield* note(run, "after")
      return "rested"
    }),
  naps: (run) =>
    Effect.gen(function* () {
      for (let nap = 0; nap < 4; nap += 1) yield* run.step.sleep(`nap-${nap}`, "1 second")
      yield* note(run, "after")
      return "rested"
    }),
  approve: (run) =>
    Effect.gen(function* () {
      yield* note(run, "requested")
      if (run.params.early) yield* run.step.sleep("gap", "1 second")
      const by = yield* approval(run)
      yield* note(run, "approved", `approved:${by}`)
      yield* report(run, `approved by ${by}`)
      return `approved by ${by}`
    }),
  hold: (run) =>
    Effect.gen(function* () {
      yield* reserve(run)
      return `held for ${yield* approval(run)}`
    }),
  // The rollback reports the failure, so the parent hears of it only after the compensation ran.
  checkout: (run) =>
    Effect.gen(function* () {
      yield* reserve(run, (reason) => tell(run, `child ${reason}`))
      if (run.params.abandon) return yield* Effect.fail(HeraError.conflict())
      if (run.params.decline) yield* declined(run)
      yield* note(run, "charge", "charged")
      return "charged"
    }),
  parent: (run) =>
    Effect.gen(function* () {
      const greeting = yield* child(run, { scenario: "greet" })
      yield* note(run, "parent", `parent:${greeting}`)
      return `parent got ${greeting}`
    }),
  parentOfWaiting: (run) =>
    Effect.gen(function* () {
      const approved = yield* child(run, { scenario: "approve" })
      yield* note(run, "parent", `parent:${approved}`)
      return `parent got ${approved}`
    }),
  parentOfFailing: (run) =>
    Effect.gen(function* () {
      const outcome = yield* child(run, { scenario: "checkout", decline: true })
      yield* note(run, "parent", `parent:${outcome}`)
      return outcome
    }),
  flaky: (run) =>
    Effect.gen(function* () {
      yield* run.step.do(
        "flaky",
        (ctx) => Effect.andThen(append(run.id, "attempt"), ctx.attempt < 3 ? Effect.die(`attempt ${ctx.attempt} died`) : Effect.void),
        { config: attempts(5) }
      )
      yield* run.step.sleep("after-flaky", "1 second")
      yield* note(run, "after")
      return "recovered"
    }),
  crash: (run) =>
    run.step.do(
      "crash",
      () => Effect.andThen(append(run.id, "crash"), Effect.die(Object.assign(new Error("boom: request timed out"), { code: 1n }))),
      { config: attempts(1) }
    ),
  retry: (run) =>
    Effect.map(
      run.step.do(
        "flaky",
        (ctx) =>
          Effect.andThen(
            append(run.id, `attempt:${ctx.attempt}`),
            ctx.attempt < 3 ? Effect.fail(HeraError.badGateway()) : Effect.succeed(ctx.attempt)
          ),
        { config: attempts(5) }
      ),
      (attempt) => `succeeded on attempt ${attempt}`
    ),
  // A step cannot hold a durable sleep here, so the sleep comes before the step that stamps the time.
  wakeInStep: (run) =>
    Effect.gen(function* () {
      yield* run.step.sleep("inside", "1 second")
      const at = yield* run.step.do("nap-in-step", () => Effect.as(append(run.id, "woke"), new Date()))
      yield* note(run, "decoded", at instanceof Date ? "decoded" : "not decoded")
      return at.toISOString()
    }),
  guarded: (run) =>
    Effect.gen(function* () {
      yield* reserve(run)
      const by = yield* approval(run).pipe(
        Effect.catchCause(() => Effect.as(append(run.id, "caught"), "nobody")),
        Effect.ensuring(append(run.id, "ensured"))
      )
      yield* note(run, "done", `done:${by}`)
      return `guarded for ${by}`
    }),
  // Raced inside one step, so the winner is stored.
  race: (run) =>
    Effect.gen(function* () {
      const runner = (name: string, millis: number) =>
        Effect.promise(() => new Promise<string>((resolve) => setTimeout(() => resolve(name), millis)))
      const winner = yield* run.step.do("race", () => Effect.raceAll([runner("slow", 1_500), runner("medium", 700), runner("fast", 50)]))
      yield* note(run, "raced", `raced:${winner}`)
      yield* approval(run)
      return winner
    }),
  // What `hera-no-step-race` refuses. Every step answers from storage at once on a replay, so the
  // first in the list wins there.
  raceSteps: (run) =>
    Effect.gen(function* () {
      const runner = (name: string, millis: number) =>
        run.step.do(name, () => Effect.andThen(Effect.sleep(millis), Effect.as(append(run.id, `ran:${name}`), name)))
      // ast-grep-ignore: hera-no-step-race
      const winner = yield* Effect.raceAll([runner("slow", 400), runner("fast", 20)])
      yield* append(run.id, `won:${winner}`)
      yield* approval(run)
      return winner
    }),
  suspends,
  recover: (run) =>
    Effect.catch(
      run.step.do("fail", () => Effect.andThen(append(run.id, "fail"), Effect.die("boom")), { config: attempts(0) }),
      () => run.step.do("recovered", () => Effect.as(append(run.id, "recovered"), "recovered"))
    ),
  fanout: (run) =>
    Effect.map(
      Effect.all(
        [1, 2, 3].map((part) => run.step.do(`part-${part}`, () => Effect.as(append(run.id, `part:${part}`), part))),
        { concurrency: "unbounded" }
      ),
      (parts) => parts.reduce((sum, part) => sum + part, 0)
    ),
}
