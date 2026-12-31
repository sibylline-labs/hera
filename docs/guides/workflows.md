# Durable Workflows: `Hera.workflow`

`@sibylline-labs/hera/workflow` writes a [Cloudflare Workflow](https://developers.cloudflare.com/workflows/) as Effects. `Hera.workflow` builds the class to export, each step runs an Effect, and `Hera.nonRetryable` marks a failure that no retry can cure. Hera also refuses, on your machine, the values and event types that production refuses and local development lets through.

The subpath is separate from the root barrel because it imports `cloudflare:workflows`. If your bundler lists external modules, add `cloudflare:workflows` beside `cloudflare:workers`.

## 1. Usage

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraError } from "@sibylline-labs/hera/errors"
import { Hera } from "@sibylline-labs/hera/workflow"

interface Env {
  readonly STOCK: { hold(sku: string): Promise<string>; release(sku: string): Promise<void> }
}

export class OrderWorkflow extends Hera.workflow<Env>()({
  name: "Orders.fulfil",
  payload: Schema.Struct({ sku: Schema.String }),
  run: Hera.fn("Orders.fulfil")(function* (event, step, env) {
    const { sku } = event.payload

    const holdId = yield* step.do(
      "hold stock",
      () => Effect.tryPromise({ try: () => env.STOCK.hold(sku), catch: () => HeraError.badGateway() }),
      {
        config: { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } },
        rollback: () => Effect.promise(() => env.STOCK.release(sku)),
      },
    )

    const { payload } = yield* step.waitForEvent("approval", {
      type: "order-approval",
      timeout: "2 days",
      schema: Schema.Struct({ approved: Schema.Boolean }),
    })
    if (!payload.approved) return yield* HeraError.forbidden("The order was declined")

    return { holdId }
  }),
}) {}
```

`Hera.workflow<Env>()` takes the environment type, and the second call infers the payload from its schema. Bind the class as you would any Workflow. `run` gets the event (`payload`, `instanceId`, `timestamp`), the steps and `env`, and may use `HeraCtx`. Its request id is derived from the instance, so every replay logs under the same one.

| Step | Answers |
|---|---|
| `step.do(name, (ctx) => effect, { config?, rollback?, rollbackConfig? })` | the effect's result, stored once it succeeds |
| `step.waitForEvent(name, { type, timeout?, schema? })` | `{ payload, timestamp }` of the event sent with that `type` |
| `step.sleep(name, duration)`, `step.sleepUntil(name, at)` | nothing |

`run` starts again from the top after a sleep, a wait or an eviction, and a finished step then answers its stored result. Do anything with an effect outside `run` inside `step.do`, and draw random values and read the clock there too.

## 2. What retries

| The step's effect | The platform |
|---|---|
| fails with a 4xx Hera error other than 429 | stops at once |
| fails with a 429 or 5xx Hera error | retries under `config` |
| fails with an error whose `fields.retryable` is `true` or `false` | does what the field says, whatever the status |
| fails with `Hera.nonRetryable(error)` | stops at once |
| dies (a defect) | retries under `config` |

`Hera.nonRetryable` wraps a Hera error: `yield* Hera.nonRetryable(HeraError.badGateway())`, or `Effect.mapError(Hera.nonRetryable)`. Do not throw Cloudflare's `NonRetryableError` yourself. In particular, one given a custom name is retried.

A step that has failed for good fails in `run` as `HeraWorkflowStepError`: `{ step, reason, detail }`. `reason` is the code of the error the step failed with, on a replay too:

```ts
import * as Effect from "effect/Effect"
import { HeraError } from "@sibylline-labs/hera/errors"
import { Hera } from "@sibylline-labs/hera/workflow"

export class ChargeWorkflow extends Hera.workflow()({
  name: "Orders.charge",
  run: (_event, step) =>
    step.do("charge", () => Effect.fail(HeraError.forbidden())).pipe(
      Effect.catch((error) => (error.reason === "forbidden" ? Effect.succeed("declined") : Effect.fail(error))),
    ),
}) {}
```

When the failure is not handled, the instance ends `errored` with `[reason] detail` as its error, and the platform runs each started step's `rollback`, newest first. A rollback gets `{ output, error }`. `output` is `undefined` for a step that failed or was still running, so the undo must work without it.

A pause, restart or terminate is not a step failure: no handler in `run` sees it.

## Replay and interrupt rules

- **Race inside one step.** Never race steps, or put `Effect.timeout` around one: a replay can settle it differently. See [below](#race-inside-one-step).
- **A wait does not unwind `run`.** `Effect.ensuring` and finalizers around `waitForEvent` run when the wait ends, not when it starts.
- **`terminate({ rollback: true })`** runs the started steps' rollbacks. A plain `terminate()` does not.
- **A step or rollback cannot start another step.** A rollback that must tell someone makes the call itself.
- **A defect is retried** under the step's `config`, like a 5xx.
- **A duplicate `create`** is refused in production with `instance.already_exists`, and ignored by the local engine.

`test/workerd/workflow-conformance.test.ts` holds these on workerd, with 28 cases adapted from alchemy's `WorkflowEngine` suite and one that shows raced steps changing their winner.

### Race inside one step

On a replay every finished step answers from storage at once, so which one was first is lost. A race over steps that answered `fast` can answer `slow` after a pause, and a step that lost to `Effect.timeout` can answer its result:

```ts
import * as Effect from "effect/Effect"
import { HeraError } from "@sibylline-labs/hera/errors"
import { Hera } from "@sibylline-labs/hera/workflow"

interface Env {
  readonly QUOTES: { from(supplier: string): Promise<number> }
}

export class QuoteWorkflow extends Hera.workflow<Env>()({
  name: "Orders.quote",
  run: (_event, step, env) => {
    const from = (supplier: string) =>
      Effect.tryPromise({ try: () => env.QUOTES.from(supplier), catch: () => HeraError.badGateway() }).pipe(
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(HeraError.badGateway()) }),
      )

    // Refused, because nothing stores the winner:
    //   Effect.raceAll([step.do("quote a", () => from("a")), step.do("quote b", () => from("b"))])

    // The step stores the winner, and every replay reads it back.
    return step.do("quote", () => Effect.raceAll([from("a"), from("b")]))
  },
}) {}
```

The raced effects share the step's attempts: a retry starts the race again. When each effect must be stored on its own, run the steps together with `Effect.all` and choose from the results.

Limit a step with a timeout of its own:

- `config: { timeout }` on `step.do` limits each attempt, and a retry gets the full time again.
- Inside the body, `Effect.timeoutOrElse`, as above, limits one call. A plain `Effect.timeout` does not compile there, because a step fails only with a Hera error.
- `timeout` on `step.waitForEvent` limits the wait. To wait for whichever of two events comes first, send both with one `type` and tell them apart by the payload.

The shipped [`hera-no-step-race`](../../rules/ast-grep/hera-no-step-race.yml) lint rule refuses `Effect.race`, `raceFirst`, `raceAll`, `raceAllFirst`, the `timeout` family, `Promise.race` and `Promise.any` over a step. It follows a step by name within one file. In a file that imports `@sibylline-labs/hera/workflow`, it also counts a helper from another file that is handed `step`. It does not see steps pushed into an array, a timeout kept in a const, or a forked step, so keep to the form above there too.

## 3. What Hera refuses

Cloudflare's local engine is more permissive than production. Hera makes these checks itself, so they fail the same way in both:

| Refused | `reason` |
|---|---|
| a trigger payload, received event or step result over 1 MiB | `payload_too_large` |
| a step result that is not plain data | `workflow_result_unserializable` |
| a `waitForEvent` type outside `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$`, or over 100 characters | `workflow_event_type_invalid` |
| a payload that does not match its schema | `invalid_request` |

The size is an estimate that errs high, so a result just under 1 MiB may be refused. Store large results elsewhere and return a reference. A `ReadableStream<Uint8Array>` result is not held to the cap.

Plain data is what a replay can read back unchanged: strings, numbers, bigints, booleans, `null`, `undefined`, dates, binary data, and arrays, maps, sets and plain objects of those. An `Error`, a function, a `Redacted` or a class instance (an `Option`, a `Schema.Class`) is refused anywhere inside a result, because storage would strip it or, for a secret, keep it.

See [the error codes](../ERRORS.md#workflow-codes-sibylline-labsheraworkflow) for fixes.

## 4. Logs and telemetry

Hera logs `hera.workflow.attempt_failed`, `hera.workflow.attempt_defect`, `hera.workflow.result_refused`, `hera.workflow.failed` and `hera.workflow.defect`, with the workflow, instance and step names. A defect is logged by class name and fingerprint. Its text is never logged and never stored in the instance, where `status()` would show it.

Pass `telemetry` (a `HeraTelemetry`, or a function of `env`) to export spans. Each attempt is exported on its own as soon as it ends, because a run that sleeps for days may never finish in the isolate that started it.

## 5. Testing

Run a workflow on [Miniflare](https://developers.cloudflare.com/workers/testing/miniflare/), which has the real engine. A test that only imports the module outside workerd resolves `cloudflare:workflows` to `@sibylline-labs/hera/testing/cloudflare-workflows` ([testing guide](testing.md#3-testing-tenantdurableobject-in-memory-maketesttenantdoharness)). That stub has the error class and no engine.
