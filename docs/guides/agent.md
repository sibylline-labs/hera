# Agents (`Hera.agent`, `Hera.agentTool`, `HeraAgentEgress`)

`@sibylline-labs/hera/agent` hosts a [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) agent on a `TenantDurableObject`. The agent runs Gemini models through the Cloudflare AI Gateway, and every model request is metered. The subpath is separate from the root barrel, so Pi, pi-ai and `agents` stay out of a Worker that does not run agents.

Six pieces make up the plane:

| Piece | What it is |
|---|---|
| `Hera.agent(def)` | an abstract `TenantDurableObject` class with `submit`, `cancel`, `waitingTools`, `decideTool`, `dispose` and `purgeStorage` doors |
| `Hera.agentTool({ name, description, input, execute })` | a tool over an Effect Schema input, decoded strictly from the model's raw arguments |
| `HeraAgentCapability` | tools, prompt slots and a tool plan (budgets, approvals) composed into an agent as one unit |
| `HeraAgentEgress` | the Gemini API route through the gateway, with a host allowlist and one meter row per request |
| `HeraModelTiers`, `HeraAgentModelDial` | the tiers an agent asks for (`flash`, `general`, `frontier`) and the managed variables that decide which model each one is, without a deploy |
| `HeraAgentTest` (`@sibylline-labs/hera/testing/agent`) | a scripted model served at the egress seam, so tests never import Pi |

**Install the agent packages yourself.** `agents@0.38.1` and `@earendil-works/chord`, `pi-ai`, `pi-durable`, `pi-schema` and `pi-telemetry` at `1.12.0` are Hera's optional peer dependencies, not hard ones, so a consumer that only uses the CLI or core planes never downloads them. A consumer of `@sibylline-labs/hera/agent`, `/agent/telemetry` or `/testing/agent` adds them to its own `package.json` at exactly these versions:

```bash
bun add agents@0.38.1 @earendil-works/chord@1.12.0 @earendil-works/pi-ai@1.12.0 @earendil-works/pi-durable@1.12.0 @earendil-works/pi-schema@1.12.0 @earendil-works/pi-telemetry@1.12.0
```

**With npm, add overrides.** `agents@0.38.1` declares Pi `~1.11.0`, so npm refuses this set with `ERESOLVE`. Hera's tests run `agents@0.38.1` on Pi 1.12.0. Bun installs the set as it is.

```json
"overrides": {
  "agents": {
    "@earendil-works/chord": "1.12.0",
    "@earendil-works/pi-ai": "1.12.0",
    "@earendil-works/pi-durable": "1.12.0",
    "@earendil-works/pi-schema": "1.12.0",
    "@earendil-works/pi-telemetry": "1.12.0"
  }
}
```

**Upgrading from Pi 1.4.0 cannot be undone.** The first open of an object migrates its `pi_*` tables. Finished runs stay readable and a run in flight resumes. A build on Pi 1.4.0 then refuses the object (`SQLite schema version 3 is newer than supported version 2`), so after the deploy, fix forward or purge the object.

Hera's own dev install runs the same pins, and `test/hygiene/agent-pins.test.ts` moves them as one group.

## 1. A host and a tool

```ts
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { Hera } from "@sibylline-labs/hera/agent"

interface Env {
  readonly CF_ACCOUNT_ID: string
  readonly AI_GATEWAY_ID: string
  readonly GEMINI_API_KEY: string
  readonly AI_GATEWAY_TOKEN?: string
}

export class CanonAgent extends Hera.agent<Env>({
  service: "support-agents",
  agent: "triage",
  instructions: "You audit a candidate entry against canon. Report a contradiction with the tool.",
  tools: (host) => [
    Hera.agentTool({
      name: "report_contradiction",
      description: "Record that a candidate contradicts a canon entry.",
      input: Schema.Struct({ section: Schema.String, entry: Schema.String, reason: Schema.String }),
      // Replay-safe by default: key the side effect on callId so a rerun after an eviction is a no-op.
      execute: ({ section, entry, reason }, { callId }) =>
        Effect.sync(() => {
          host.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO findings (call_id, section, entry, reason) VALUES (?, ?, ?, ?)",
            callId, section, entry, reason
          )
          return "recorded"
        }),
    }),
  ],
  model: { tier: "flash", effort: "low" },
  egress: (env) => ({
    accountId: env.CF_ACCOUNT_ID,
    gateway: env.AI_GATEWAY_ID,
    apiKey: Redacted.make(env.GEMINI_API_KEY),
    gatewayToken: env.AI_GATEWAY_TOKEN === undefined ? undefined : Redacted.make(env.AI_GATEWAY_TOKEN),
  }),
}) {}
```

A caller submits through the stub. `submit` resolves once the input is durable, before the model runs. `operationId` is the idempotency key, so a resubmit answers `accepted: false`.

```ts no-check
const receipt = await env.AGENTS.getByName(orgDoName(orgId)).submit({ operationId, prompt })
await env.AGENTS.getByName(orgDoName(orgId)).cancel({ operationId })
```

### One object per run

Pass `durableObject: { runKeyed: true }` to host each run on its own object, named `org:<OrgId>:run:<runKey>` ([Durable Objects §1](durable-objects.md#one-object-per-run-runkeyed)). Pi's tables, the meter and the alarm then belong to that run alone, and `purgeStorage()` deletes one run without touching the org's others. `this.orgId` is the org from the name, so the egress metadata, telemetry `tenant` and logs stay per org; `this.runKey` is the run. `submit`, `cancel`, `wait` and the alarm path work as on a per-org agent; the workerd test proves isolation, alarm resume after a forced eviction and single-run purge.

```ts no-check
export class ResolveAgent extends Hera.agent<Env>({ ...definition, durableObject: { runKeyed: true } }) {}

const run = getTenantRunStub(env.RESOLVE_AGENTS, orgId, runKey)
const receipt = await run.submit({ operationId, prompt })
```

### What the host does

- **Lifecycle.** Pi's `Lifecycle` is installed on first use (`Lifecycle.install(this).use(harness)`), so construction writes nothing. Lifecycle owns the platform alarm. Hera's composite pass (outbox, named jobs, domain slot) runs as its one host job, `hera:composite`, through a `LifecycleAlarmDriver` (see [Durable Objects](durable-objects.md)).
- **Evictions.** Pi keeps a run's transcript, tasks and trace carrier in its own `pi_*` tables. An eviction mid-run leaves the job due, so the alarm reopens Pi and the run resumes. A `replay: "safe"` tool interrupted mid-call reruns with the same `callId`: execution is at-least-once, so a handler keyed on `callId` writes its effect once. The workerd test runs three forced evictions and checks that the run settles, that each `callId` writes one side effect, that every task stays under one trace id, and that the exported spans are one tree under the run span.
- **Telemetry.** Pass `telemetry: (env) => ({ sink, contentExport })` and the harness opens with an [`HeraAgentTelemetry`](agent-telemetry.md) context. Spans are flushed as each Pi checkpoint phase settles, when Pi transitions to idle or sleeping, when job dispatch returns and when an operation settles. Pass `run: this.agentTelemetry?.startRun()` to `submit`, and end the run with `invokeAgent({ run: this.runTraceCarrier(session, operationId) })`, to export each run as one tree rooted at `invoke_agent`, across evictions too ([the run span](agent-telemetry.md#the-run-span)).
- **SQL cost.** The host's own statements go through the object's SQL cost meter, so a hot one writes `hera.sql_hot_query`; set thresholds or observe samples with `durableObject: { sqlCost }` ([Durable Objects §11](durable-objects.md#11-sql-cost-and-herasql_hot_query)). `host.agentMeter.rows()` reads the whole table, so it reports as hot once the object holds 250 rows.
- **Purge.** `purgeStorage()` is single-flight and idempotent per instance: it clears the driver's job (when `cf_agents_jobs` exists), disables Lifecycle alarms, disposes the harness (awaiting any in-flight open or call) and closes the meter (`beforePurge`), then runs `deleteAll()`, `afterPurge()` and the deferred `abort()`. Once `purgeStorage()` has begun (or `dispose()` has been called), `pi()`, `lifecycle`, model-pin writes and every `PiHarness` / `PiSession` / `PiSessions` operation refuse with `HeraSqlError` instead of reopening, and `alarm()` runs no Pi job. No `pi_*`, `cf_agents_*` or `_hera_*` table survives, and no alarm is left armed.

## 2. Tools: strict input, replay-safe by default

Pi validates tool arguments with a coercing validator: `{key:3}` against a string schema becomes `{key:"3"}`. `Hera.agentTool` therefore decodes the model's raw arguments with the Effect schema in Pi's `prepareArguments`, before coercion. A mismatch becomes an error tool result (`agent_tool_input_invalid`) for the model, and the handler never runs. `execute` decodes again with `Schema.decodeUnknownEffect` for the typed value.

- The parameters the model sees are generated from `input` via `Schema.toJsonSchemaDocument` after normalizing wire-side `Undefined` (`Schema.optional`, `Schema.withDecodingDefault`, `Schema.OptionFromOptional`, `Schema.UndefinedOr`) as absent-or-`T` rather than nullable — matching `prepareArguments`, while `Schema.NullOr` (and `Schema.optional(Schema.NullOr(...))`) documents nullable fields. A `Schema.isPattern` regex whose flags effect cannot export (anything outside `/^[dg]*uy?$/`) throws a `TypeError` at declaration naming the tool and regex; add the `u` flag.
- The handler's context is `{ callId, session, operationId }`. `operationId` is the id the running run was submitted under, so a tool on a host with several conversations at once attributes its work to the right run. It is `undefined` only outside a `Hera.agent` host (a hand-built Pi `Harness`, a bare `toRegistration`). A sub-conversation resolves through its owner. Two inputs steered into one running conversation share the earliest placed operation's id.
- `replay` defaults to `"safe"`. Pi's own default is `"unsafe"`, under which an interrupted call never reruns. Pass `replay: "unsafe"` for a tool whose side effect cannot be keyed on `callId`, or give it `recover`.
- A typed failure reaches the model as `tool failed: <Tag> (<code>)`, never its message.
- `HeraAgentTool` is branded, so `def.tools` accepts only `Hera.agentTool` output. The `hera-agent-tool-via-hera` lint flags a raw Pi `ToolRegistration`, `defineTool`, `defineExtension`, `createRegistry` and the like anywhere outside `src/server/agent/`.

### A side effect that must not run twice: `recover`

An interrupted `replay: "unsafe"` call ends as an error, and nobody learns whether the payment went through. Give the tool a `recover` handler and Hera asks it instead:

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Hera } from "@sibylline-labs/hera/agent"

declare const payments: {
  readonly create: (order: string, key: string) => Effect.Effect<string>
  readonly find: (key: string) => Effect.Effect<string | undefined>
}

export const pay = Hera.agentTool({
  name: "pay",
  description: "Pay an order.",
  input: Schema.Struct({ order: Schema.String }),
  execute: ({ order }, { callId }) => payments.create(order, callId),
  recover: (_input, { callId }) =>
    Effect.map(payments.find(callId), (id) =>
      id === undefined ? { text: "The payment did not go through. Nothing was charged.", isError: true } : `Paid: ${id}`
    ),
})
```

- `recover` runs when an eviction cut `execute` off. It gets the same input, `callId`, `session` and `operationId`, and its answer is the call's result. `execute` never runs again for that call.
- An eviction during `recover` runs `recover` again, so make it idempotent. After five interruptions in a row without progress, Pi ends the call with an error and asks nobody.
- An eviction before `execute` began is not an interruption: the call simply starts.
- `recover` implies `replay: "unsafe"`; `replay: "safe"` beside it does not compile. A cancelled run does not call it, and `contentExport` does not record its input or answer.

### Capabilities: tools, prompt slots and tool plans together

`capabilities` composes an agent from parts that each bring their own tools, prompt text and rules:

```ts
import * as Effect from "effect/Effect"
import { Hera, type HeraAgentCapability, type HeraAgentEgressConfig } from "@sibylline-labs/hera/agent"

interface Env {
  readonly MODEL_EGRESS: HeraAgentEgressConfig
}
declare const refundLimit: (session: string) => Effect.Effect<number>
declare const openIncident: () => Effect.Effect<string | null>

const base: HeraAgentCapability = { name: "base", context: { policy: "Refund only unopened orders.", tone: "Be brief." } }

const incidents: HeraAgentCapability = {
  name: "incidents",
  context: {
    tone: null, // clears the slot `base` filled
    incident: () => openIncident(), // asked once per operation; null leaves the slot out
  },
}

const budget: HeraAgentCapability = {
  name: "budget",
  plan: ({ session, counted }) =>
    Effect.map(refundLimit(session), (limit) =>
      counted < limit ? { position: "ready", counted: true } : { position: "blocked", reason: `All ${limit} calls are spent.` }
    ),
}

const approval: HeraAgentCapability = {
  name: "approval",
  plan: ({ tool }) =>
    Effect.succeed(tool === "refund" ? { position: "waiting", reason: "A refund needs a person." } : { position: "ready", counted: false }),
}

export class SupportAgent extends Hera.agent<Env>({
  service: "support-agents",
  agent: "support",
  instructions: "Help the customer.",
  tools: () => [],
  capabilities: () => [base, incidents, budget, approval],
  egress: (env) => env.MODEL_EGRESS,
}) {}
```

**Prompt slots.** Each slot is sent as `<name>…</name>` after `instructions`. A later capability replaces an earlier one's slot, and `null` clears it. An Effect slot is evaluated once per operation. Its text is stored in `_hera_agent_prompt_chunks` before the request goes out, so a run keeps its prompt through an eviction. The next operation evaluates it again, and only a changed slot is sent. The Effect has no error channel, so it must decide what the prompt says when a lookup fails. If it dies, the model keeps the text it already has, `hera.agent.prompt_chunk_failed` is logged and the next request tries again. Names match `[a-z][a-z0-9_-]*`; `preamble` and `instructions` are taken.

**Tool plans.** A plan decides every tool call of the agent before it runs:

| Answer | What happens |
|---|---|
| `{ position: "ready", counted }` | the call runs; `counted: true` adds one to the run's `counted` |
| `{ position: "blocked", reason }` | the model gets an error result with `reason`, and the tool does not run |
| `{ position: "waiting", reason }` | the call is held, through evictions, until `decideTool` answers it |

- **Order.** Plans run in capability order and stop at the first `blocked`; else any `waiting` holds the call. Put a budget before an approval, so nobody is asked about a call that cannot run.
- **An answer is final.** It is stored in `_hera_agent_tool_plans` under the call's own task and never updated. Raising a limit admits the next call the model makes, not one it was already refused, also after an eviction.
- **Counting.** `counted` is the number of counted calls admitted for the operation so far. Two calls of one round cannot both take the last unit. An approved call counts, and its budget is checked when it is admitted, not when it was asked about.
- **Deciding.** `waitingTools()` lists held calls as `{ session, operationId, callId, tool, reason, atMs }`. `decideTool({ session, callId, allowed, reason? })` answers one and wakes the run. The first decision stands, and a later one gets `accepted: false`. Neither method checks its caller, so check it in the Worker route that calls them.
- **Deploys.** A held call stays held when a new version drops the plan that held it. If the new version drops the tool, the call ends with an error and stops being listed.
- **Side effects.** A plan can be asked again before its answer is stored, so key a notification on `callId`. A plan that dies, or an answer that cannot be stored, blocks the call and logs `hera.agent.tool_plan_failed`.
- Both tables hold a session's current operation, and any call still held, and `purgeStorage()` removes them.

```ts no-check
const agent = env.AGENTS.getByName(orgDoName(orgId))
const [held] = await agent.waitingTools()
if (held) await agent.decideTool({ session: held.session, callId: held.callId, allowed: true })
```

## 3. Egress: the AI Gateway route, the allowlist and the meter

Model requests go to `https://gateway.ai.cloudflare.com/v1/<accountId>/<gateway>/google-ai-studio/v1beta`. Each request carries:

| Header | When |
|---|---|
| `x-goog-api-key` | always: the Gemini API key, a Worker secret of the consumer |
| `cf-aig-metadata` | always: `{ tenant, agent, service }`, with the tenant taken from the object's own name |
| `cf-aig-authorization: Bearer <token>` | only when `gatewayToken` is set (an Authenticated Gateway). There is no separate gateway token by default (Dan, Nov-07) |

- **Allowlist.** A request whose `baseUrl` is not `https` on `HERA_AGENT_EGRESS_HOSTS` (`gateway.ai.cloudflare.com`, no port, no credentials) is refused before it leaves, with `agent_egress_host_denied`. A refusal never falls back to another model.
- **Meter.** Each request writes one row to `_hera_agent_meter`: input, candidates, thoughts, cached and total tokens from the last `usageMetadata` chunk. The row is keyed by the gateway's `cf-aig-log-id` (the Gemini `responseId` when no gateway header is present), so a replayed response with a key already metered writes nothing. A response that reports usage with neither key is still metered, under a fresh `unkeyed-*` key. A failed request with no usage writes no row. Each row also carries the `operationId` of the run that issued the request (`undefined` for a row written before the column existed), so per-run usage and budgets stay separate when several conversations run at once. The response's own metadata is on the row too: `responseId`, `responseModel` (the model the provider says answered), `finishReason` (its own word, such as `STOP`) and `respondedAtMs` (when the first chunk arrived; `atMs` is when the request settled). An existing table gains the nullable columns it lacks on its next write; old rows are not backfilled. Read the rows with `host.agentMeter.rows()`.
- **Config.** A missing or malformed `accountId`, `gateway` or `apiKey` fails closed with `agent_egress_unconfigured`, which names the field and never the value.

## 4. Model tiers

An agent asks for a tier and an effort, never for a model:

```ts no-check
model: { tier: "flash", effort: "medium" },
fallback: { tier: "general", effort: "low" },
```

| Tier | For | Model when no variable says otherwise |
|---|---|---|
| `flash` | fast, cheap work | `gemini-helium` |
| `general` | everyday reasoning | `gemini-4-neon` |
| `frontier` | the hardest work | `gemini-4-carbon` |

`effort` is `low`, `medium` or `high`, one scale whatever the provider. Hera sends the model's highest thinking level at or under it, or the model's lowest when it has none that low.

- **Defaults.** With no `model` an agent runs `flash` at `low`. With no `fallback` it falls back to `general` at `low`, or to `flash` when `general` is the primary. Pass `fallback: null` for none.
- **A fallback is another tier.** One on the primary's own tier is refused when the class is defined (`agent_model_refused`, field `fallback`), because it would share the quota or the outage that failed the primary. When a variable puts both on one model, the run has no fallback.
- **Remapping a tier.** The Logfire managed variable `agents_model_tiers` holds the table: `{ "flash": "gemini-helium", "general": "gemini-4-neon", "frontier": "gemini-4-carbon" }`. Every key is optional. A changed value reaches each agent that wires `variables` at its next run, within the reader's one-minute cache. A refused id costs only its own tier the override.

A primary that fails before any content is re-issued once on the fallback, and each request is metered separately, under the id that ran. Hera's thinking level wins over the session's.

### Models behind the tiers

The catalog holds the ids whose limits, prices and thinking levels are pinned in Hera:

| Id | Thinking levels |
|---|---|
| `gemini-helium` | `minimal` to `high` |
| `gemini-4-neon` | `low` to `high` |
| `gemini-4-carbon` | `low` to `high` |
| `gemini-4-hydrogen` | `low` to `high` |
| `gemma-4-26b-a4b-it` | `minimal`, `high`, or off |

Any other well-formed `gemini-*` or `gemma-*` id works too. It gets a 1,048,576-token context window, 65,536 output tokens, the levels `minimal` to `high`, and a cost of 0 because its price is unknown, so price such a run from the meter's token counts. `gemini-2.5-flash`, `gemini-4-argon` and their variants, a malformed id and an unknown level are refused with `agent_model_refused`. No Gemini model in the catalog can stop thinking.

`HeraKnownAgentModelId` is the union of the catalogued ids.

### Changing one agent's model without a deploy

Wire `variables` and each new run reads the tier table and the agent's own variable. The agent's variable is where a specific model is named, when a tier will not do; `model` and `fallback` apply when it is unset.

```ts
import { HeraConfig } from "@sibylline-labs/hera/config"
import { Hera, type HeraAgentEgressConfig } from "@sibylline-labs/hera/agent"

interface Env {
  readonly LOGFIRE_READ_TOKEN: string
  readonly LOGFIRE_BASE_URL: string
  readonly MODEL_EGRESS: HeraAgentEgressConfig
}

// One per isolate: every agent shares its cache, so a variable costs one read a minute.
const readers = HeraConfig.dialReaders()

export class TriageAgent extends Hera.agent<Env>({
  service: "support-agents",
  agent: "support.triage@2", // reads agents_support_triage_model
  instructions: "Triage the ticket.",
  tools: () => [],
  model: { tier: "flash", effort: "medium" },
  variables: (env) => readers.reader({ token: env.LOGFIRE_READ_TOKEN, base: env.LOGFIRE_BASE_URL }),
  egress: (env) => env.MODEL_EGRESS,
}) {}
```

- **Name.** The default is `agents_<agent>_model`, with the agent in snake_case and a trailing `@<version>` dropped. Set `modelVariable` for another name.
- **Value.** Another tier (`{ "tier": "general", "effort": "high" }`), an id (`"gemini-helium"`), or an id with its level (`{ "id": "gemini-helium", "thinking": "medium" }`). Either object takes a `fallback` in the same three forms, or `null` for none; left out, the code's fallback applies.
- **Level.** A tier with no `effort` takes the code's. An id with no `thinking` takes the code default's level if the model has it, else `low`, else off.
- **Failure.** An unset or unreachable variable, a refused id, a level the model lacks and a malformed value each run the code default whole. All but an unset variable or a missing token write a `hera.agent.model_dial_fallback` warning with the variable and the reason, for the tier table as for the agent's own variable. The read never fails, and waits at most 1.5 s.
- **Pinning.** `submit` pins the model to the operation in `_hera_agent_run_models` and answers it as `receipt.model`. A run keeps its model and level through a changed variable and an eviction, a queued run keeps its own, and a resubmit answers the first pin. The pin overrides `session.setModel`. `purgeStorage()` removes it.

To store the choice before the run starts, call `resolveModel()` from a method of the class and pass the answer on: `this.submit({ operationId, prompt, model })`. An explicit `model` pins the run the same way and skips the variables. A fallback that a later version refuses is dropped from a stored choice, and the run goes on without it. It also works without `variables`, but it moves the session, so a later `submit` with no `model` stays on it.

Without `variables` or `submit({ model })` nothing is pinned, and a run uses its session's model.

### Using the dial without an agent

`@sibylline-labs/hera/agent/models` holds the tiers, the ids and the dial and imports no Pi package, so a Worker that calls Gemini directly reads its model the same way:

```ts
import { HeraConfig } from "@sibylline-labs/hera/config"
import { HeraAgentModelDial } from "@sibylline-labs/hera/agent/models"

const readers = HeraConfig.dialReaders()
const draftModel = HeraAgentModelDial.make({ name: "draft_model", model: { tier: "flash", effort: "low" } })

/** An Effect of `{ model: { id, thinkingLevel?, fallback }, source, tiers }`; it never fails. */
export const currentDraftModel = (env: { readonly LOGFIRE_READ_TOKEN?: string; readonly LOGFIRE_BASE_URL?: string }) =>
  draftModel.read(readers.reader({ token: env.LOGFIRE_READ_TOKEN, base: env.LOGFIRE_BASE_URL }))
```

## 5. Testing without Pi

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Hera, type HeraAgentUpstream } from "@sibylline-labs/hera/agent"
import { HeraAgentTest } from "@sibylline-labs/hera/testing/agent"

class ReportAgent extends Hera.agent({
  service: "support-agents",
  agent: "triage",
  instructions: "Report contradictions.",
  tools: () => [
    Hera.agentTool({
      name: "report_contradiction",
      description: "Record a contradiction.",
      input: Schema.Struct({ section: Schema.String, entry: Schema.String, reason: Schema.String }),
      execute: () => Effect.succeed("recorded"),
    }),
  ],
  egress: () => ({ accountId: "acct", gateway: "gw", apiKey: "test-key" }),
}) {}

export class TestReportAgent extends ReportAgent {
  protected override createEgressUpstream(): HeraAgentUpstream {
    return HeraAgentTest.script([
      HeraAgentTest.toolCall("report_contradiction", { section: "Pricing", entry: "E-7", reason: "price differs" }),
      HeraAgentTest.text("Reported."),
    ])
  }
}
```

A step is picked by the number of assistant replies already in the transcript. A script is therefore stateless, and a request re-issued after an eviction gets the same step and the same call ids (`call_<step>_<n>`). Each reply also emits a Gemini-shaped chunk with `usageMetadata` and a `cf-aig-log-id`, so the allowlist, thinking level and meter run unchanged. `HeraAgentTest.meterRows(sql)` reads the rows back.

To test a dialled model, override `createModelVariables()` with any `HeraManagedVariables`, for example `HeraConfig.managedVariables` over a fake `fetch`.

Bundle with esbuild (the settings `cf`'s Vite build uses for workerd), not `bun build`. Bun's bundler wraps pi-ai's cyclic modules in lazy initialisers whose order breaks pi-ai's telemetry. `test/workerd/agent-host.test.ts` shows the esbuild settings: `platform: "neutral"`, the `workerd` / `worker` / `browser` conditions, and Node builtins external under `nodejs_compat`.

## 6. Bundle size

Reading from a deploy dry run (Nov-07, before the move to `cf`) on `test/workerd/fixture/agent-worker.ts` (one `Hera.agent`, one tool, the scripted model, `nodejs_compat`): **Total Upload 2749.52 KiB, gzip 482.94 KiB** (Nov-07). That is within the Workers 3 MiB (gzip) free-plan limit, with about 2.5 MiB to spare. pi-ai's Google adapter and `@google/genai` make up most of it. Moving from Pi 1.4.0 to 1.12.0 took the same fixture, minified with esbuild, from 315 KB to 359 KB gzip (Dec-29).

## 7. Errors

| Code | Status | Raised when |
|---|---|---|
| [`agent_tool_input_invalid`](../ERRORS.md#agent_tool_input_invalid) | 400 | the raw tool arguments fail the input schema |
| [`agent_model_refused`](../ERRORS.md#agent_model_refused) | 400 | a tier, an effort, a fallback, a model id, a thinking level or the model variable's name is not allowed in code |
| [`agent_egress_host_denied`](../ERRORS.md#agent_egress_host_denied) | 403 | a model request targets a host off the allowlist |
| [`agent_egress_unconfigured`](../ERRORS.md#agent_egress_unconfigured) | 503 | the egress config lacks a required value |
