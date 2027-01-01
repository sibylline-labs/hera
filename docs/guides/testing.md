# Testing with `HeraTest` (`@sibylline-labs/hera/testing`)

`@sibylline-labs/hera/testing` (`src/testing/`) provides deterministic Effect test runners, pre-populated context layers, sample branded IDs and cryptographic fixtures, and HTTP/RPC fault-injection doubles for `vitest`. It needs no ambient types, so a CLI (eris) or a pure package can import it.

The in-memory SQLite Durable Object harness lives at `@sibylline-labs/hera/testing/durable-object`, because it needs `@cloudflare/workers-types` and Node types. That subpath exports its own `HeraTest`: the `/testing` one plus the DO members (`makeTestTenantDoHarness`, `inspectOutbox`, `inspectStateOutbox`, `triggerAlarm`, `makeTestDurableObjectState`; its harness records `setAlarmCalls` and `abortCalls`, the latter from `purgeStorage()`'s [deferred reset](#the-reset-after-a-purge)), with `layer` backing `HeraTenantCtx.db` by in-memory SQLite. A Worker test that needs the DO harness changes only its import path.

---

## 1. Running Effects & Controlling Time (`HeraTest.runTest`, `HeraTest.layer`)

Raw `Effect.runPromise` and hand-rolled `Layer.succeed(HeraCtx, ...)` mocks are banned by `rules/ast-grep/`. Use `HeraTest.runTest(effect, layer?)` (or `HeraTest.runTestExit`) with `HeraTest.layer(options?)`. The layer provides `HeraPublicCtx`, `HeraAuthedCtx`, `HeraTenantCtx`, `HeraCtx`, `HeraEnv`, `HeraLoggerService`, and a `TestClock`; its options include `orgId`, `actorId`, `actorKind`, `scopes`, `requestId`, `service`, `initialTimeMs`, `env`, and an optional tenant `db` (omitted, `HeraTenantCtx.db` runs no-op `exec` / `query`). `HeraTest.layer` from `@sibylline-labs/hera/testing/durable-object` instead backs `HeraTenantCtx.db` with in-memory SQLite and adds `migrations`, `seedSql`, and `deliverOutboxBatch`.

```ts
import { describe, expect, it } from "vitest";
import { Hera, HeraTenantCtx } from "@sibylline-labs/hera";
import { HeraTest } from "@sibylline-labs/hera/testing";

const readTenantAndTime = Hera.fn("Demo.readTenantAndTime")(function* () {
  const ctx = yield* HeraTenantCtx.current;
  const now = yield* HeraTest.currentTimeMillis;
  yield* HeraTest.advanceClock(5_000);
  const later = yield* HeraTest.currentTimeMillis;
  return { orgId: ctx.orgId, elapsed: later - now };
});

describe("HeraTest.runTest", () => {
  it("provides deterministic tenant context and controllable clock", async () => {
    const res = await HeraTest.runTest(
      readTenantAndTime(),
      HeraTest.layer({ initialTimeMs: HeraTest.DEFAULT_TEST_TIME_MS }),
    );

    expect(res.orgId).toBe(HeraTest.SAMPLE_IDS.orgId);
    expect(res.elapsed).toBe(5_000);
  });
});
```

---

## 2. Testing HTTP Routes & Worker RPC Doubles (`makeTestRouteRequest`, `makeTestRpcDouble`)

Use `HeraTest.makeTestRouteRequest` and `HeraTest.parseProblemDetailsResponse` to test HTTP route boundaries.

`HeraTest.makeTestRpcDouble(serviceName, impl)` wraps an object of service methods and returns those methods plus fault injection and call recording:

- `client`: a pre-bound `Hera.rpcClient` over the double, so a test can run `double.client.<method>(input)` as an `Effect`.
- `calls` / `clearCalls()`: every recorded invocation.
- `unreachable` / `setUnreachable(unreachable?, { mode })`: a service-wide `503 <service>_unavailable`. `mode` is `"envelope"` (the default, a wire failure) or `"transport"` (the call rejects, exercising the client's transport mapping).
- `rateLimited(retryAfterSeconds?)` / `clearRateLimit()`: a `429 rate_limited` carrying `retryAfter`.
- `defectOnNextCall(error?, { mode })`: a one-shot defect, scrubbed into `503 <service>_unavailable`.
- `resetFaults()`: clears every fault toggle and the call history.

```ts
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera } from "@sibylline-labs/hera";
import { HeraTest } from "@sibylline-labs/hera/testing";

const EchoRoute = Hera.publicRoute({
  method: "POST",
  path: "/echo",
  body: Schema.Struct({ message: Schema.NonEmptyString }),
  handler: ({ body }) =>
    Hera.fn("Echo.say")(function* () {
      return { echoed: body.message };
    })(),
});

describe("HeraTest route and RPC helpers", () => {
  it("rejects an invalid body with a value-stripped 400", async () => {
    const res = await EchoRoute.handle(
      HeraTest.makeTestRouteRequest({ method: "POST", path: "/echo", body: { message: "" } }),
    );

    expect(res.status).toBe(400);
    const problem = await HeraTest.parseProblemDetailsResponse(res);
    expect(problem.code).toBe("invalid_request_body");
  });

  it("scripts an RPC success, then injects an outage and a rate limit", async () => {
    const accounts = HeraTest.makeTestRpcDouble("accounts", {
      getQuota: (_input: { readonly orgId: string }) => Effect.succeed({ limit: 500 }),
    });
    const input = { orgId: HeraTest.SAMPLE_IDS.orgId };

    const quota = await HeraTest.runTest(accounts.client.getQuota(input));
    expect(quota.limit).toBe(500);
    expect(accounts.calls).toHaveLength(1);

    accounts.setUnreachable(true, { mode: "transport" });
    const outage = await HeraTest.runTest(Effect.flip(accounts.client.getQuota(input)));
    expect(outage.code).toBe("accounts_unavailable");
    expect(outage.fields?.retryable).toBe(true);

    accounts.resetFaults();
    accounts.rateLimited(30);
    const limited = await HeraTest.runTest(Effect.flip(accounts.client.getQuota(input)));
    expect(limited.code).toBe("rate_limited");
    expect(limited.retryAfter).toBe(30);
  });
});
```

---

## 3. Testing `TenantDurableObject` In-Memory (`makeTestTenantDoHarness`)

Import `HeraTest` from `@sibylline-labs/hera/testing/durable-object` (workers-types + Node types). `HeraTest.makeTestTenantDoHarness(DoClass, options?)` instantiates a `TenantDurableObject` subclass (pass the class itself) over an in-memory SQLite storage engine with a deterministic test clock. Its `options` are the Durable Object options (`deliverOutboxBatch`, `outboxBackoff`, ...) plus `orgId`, `env`, `seedSql`, and `initialTimeMs`. The harness exposes `instance`, `state`, `sqliteDb`, `advanceClock`, `setClock`, outbox inspectors (`inspectOutbox`, and `inspectStateOutbox` for `tx.stageState`), and a manual alarm trigger (`triggerAlarm`). Its storage matches workerd where chord's `DurableObjectSqliteDatabase` reaches it: `sql.exec` runs every statement of a multi-statement string and returns the last one's cursor, the cursor has `next()`, and `storage.transaction(async)` commits on resolve and rolls back on reject, beside `transactionSync`.

`TenantDurableObject` imports `cloudflare:workers`, which exists only inside workerd. Outside it, resolve the module to `@sibylline-labs/hera/testing/cloudflare-workers`, a stub that has a `DurableObject` base (and `WorkerEntrypoint`, `WorkflowEntrypoint`, `RpcTarget`, `env`). `@sibylline-labs/hera/workflow` also imports `cloudflare:workflows`, whose stub is `@sibylline-labs/hera/testing/cloudflare-workflows`:

- vitest: `resolve.alias: { "cloudflare:workers": "@sibylline-labs/hera/testing/cloudflare-workers", "cloudflare:workflows": "@sibylline-labs/hera/testing/cloudflare-workflows" }` (Hera's own `vitest.config.ts` does this).
- `bun test`: `bunfig.toml` `[test] preload = ["@sibylline-labs/hera/testing/bun-preload"]`. A preload that already stubs `cloudflare:workers` with a `DurableObject` that keeps `ctx` and `env` works as well.


```ts
import { describe, expect, it } from "vitest";
import {
  Hera,
  HeraTenantCtx,
  TenantDurableObject,
  type HeraOutboxRecord,
} from "@sibylline-labs/hera";
import { HeraTest } from "@sibylline-labs/hera/testing/durable-object";

class OrderTenantDO extends TenantDurableObject.configure({
  service: "orders-do",
  migrations: [
    {
      version: 1,
      name: "create_orders",
      sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL);",
    },
  ],
}) {
  recordOrder(id: string, amountCents: number): Promise<{ id: string; outboxId: string }> {
    const db = this.db;
    return this.runWithTenantCtx(
      Hera.fn("OrderTenantDO.recordOrder")(function* () {
        const ctx = yield* HeraTenantCtx.current;
        return yield* db.transactWithOutbox(function* (tx) {
          yield* tx.exec("INSERT INTO orders (id, amount_cents) VALUES (?, ?)", [id, amountCents]);
          const record = yield* tx.enqueueOutbox({
            type: "orders.recorded",
            payload: { id, orgId: ctx.orgId, amountCents },
          });
          return { id, outboxId: record.id };
        });
      })(),
    );
  }
}

describe("OrderTenantDO", () => {
  it("commits SQLite state and stages outbox records atomically", async () => {
    const delivered: Array<ReadonlyArray<HeraOutboxRecord>> = [];
    const harness = HeraTest.makeTestTenantDoHarness(OrderTenantDO, {
      orgId: HeraTest.SAMPLE_IDS.orgId,
      deliverOutboxBatch: (batch) => {
        delivered.push(batch);
      },
    });

    const res = await harness.instance.recordOrder("ord_1", 2500);
    expect(res.id).toBe("ord_1");

    const pending = harness.inspectOutbox();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.type).toBe("orders.recorded");

    const afterAlarm = await harness.triggerAlarm();
    expect(delivered).toHaveLength(1);
    expect(afterAlarm.outbox).toHaveLength(0);
  });
});
```

---

### Hibernating WebSockets (`HeraTest.socketPair`)

The harness holds hibernatable WebSockets the way workerd does. `HeraTest.socketPair()` gives the two ends: hand `server` to the object and act as the client with the other. Each client method settles once the object's handler has run.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, test } from "vitest";
import { HeraDurableSocket, TenantDurableObject } from "@sibylline-labs/hera/durable-object";
import { HeraTest } from "@sibylline-labs/hera/testing/durable-object";

class RoomDO extends TenantDurableObject.configure({ service: "room" }) {
  readonly live = HeraDurableSocket.make({
    ctx: this.ctx,
    attachment: Schema.Struct({ memberId: Schema.String }),
    inbound: {
      whoami: {
        schema: Schema.Struct({ type: Schema.Literal("whoami") }),
        handle: (_frame, { ws, attachment }, live) => live.send(ws, { type: "you", ...attachment }),
      },
    },
  });
  override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return this.runWithTenantCtx(this.live.onMessage(ws, data));
  }
}

test("a member is still known after the object hibernates", async () => {
  const { instance, state, harness } = HeraTest.tenantDoHarness(RoomDO);
  const { client, server } = HeraTest.socketPair();
  await Effect.runPromise(instance.live.accept(server, { attachment: { memberId: "ada" } }));

  harness.sockets.bind(new RoomDO(state, {})); // a wake: a new instance over the same state
  await client.send(JSON.stringify({ type: "whoami" }));

  expect(client.frames()).toEqual([{ type: "you", memberId: "ada" }]);
});
```

- `client.close(code, reason)` and `client.fail(error)` run `webSocketClose` and `webSocketError`. `client.closed` is how the object ended the socket, or `null`.
- A socket the object closed stays listed, and still delivers frames, until `harness.sockets.settle()` runs its close handler. That is the window in which a replaced socket and its replacement share a tag.
- A `makeTestDurableObjectState` harness has no instance to call: `harness.sockets.bind(instance)` names it.
- Node's `Response` refuses status 101, so test the accept apart from the `fetch` that answers the upgrade. Idle eviction and the network are workerd's; cover them there.

### The reset after a purge

`purgeStorage()` ends with `ctx.abort()` on the next macrotask, and the platform's next call reaches a new instance over the emptied storage. The harness does the same: after an abort, the next read of `harness.instance` (or `harness.do`) builds a fresh object with the same `env` and options, and `triggerAlarm`, `inspectOutbox` and the sockets follow it.

```ts
import { expect, test } from "vitest";
import { TenantDurableObject } from "@sibylline-labs/hera/durable-object";
import { HeraTest } from "@sibylline-labs/hera/testing/durable-object";

class GrantDO extends TenantDurableObject.configure({ service: "grants" }) {}

test("a purged object is new on the next call", async () => {
  const harness = HeraTest.tenantDoHarness(GrantDO);
  const purged = harness.instance;
  await purged.purgeStorage();
  await new Promise((resolve) => setTimeout(resolve, 0)); // the reset
  expect(harness.instance).not.toBe(purged);
});
```

Read `harness.instance` again after the reset. A reference taken before it, `const { instance } = harness` included, is the purged object, and its `this.db` refuses every statement. A test that builds its own object over `makeTestDurableObjectState` replaces it in the `onAbort` option.

### SQL cost budgets (`HeraTest.sqlCost`)

`HeraTest.sqlCost(options?)` (`makeTestSqlCost`) from `@sibylline-labs/hera/testing/durable-object` collects the
SQL cost samples of an object's `this.db` (Durable Objects guide §11). Pass its `options` as the object's
`sqlCost`; it returns `{ options, samples(), statements(), totals(), reset() }`. `statements()` has one
sample per `exec` / `query`; `samples()` adds one `frame` sample per transaction; `totals()` sums statements
only, so a transaction is not counted twice. `options.thresholds` is passed through.

A workerd fixture imports it from `@sibylline-labs/hera/testing/sql-cost` instead: that subpath exports a `HeraTest` holding only `sqlCost` / `makeTestSqlCost`, and its import graph reaches no `node:*` or `cloudflare:*` module (`testing/durable-object` loads `node:sqlite`, which workerd lacks). Same collector, same results.

Under the in-memory harness, `rowsRead` is the number of rows a statement returned (`node:sqlite` exposes
no scanned-row count) and `rowsWritten` is the rows it changed. On workerd `rowsRead` is the rows scanned,
so an index-less scan shows up only there: pin read budgets in a workerd test.

```ts
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { Hera } from "@sibylline-labs/hera";
import { HeraTest } from "@sibylline-labs/hera/testing/durable-object";

class NotesDO extends Hera.TenantDurableObject.configure({
  service: "notes",
  migrations: [{ version: 1, name: "001_notes", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY)" }],
}) {}

it("stays under its write budget", () => {
  const cost = HeraTest.sqlCost();
  const harness = HeraTest.tenantDoHarness(NotesDO, { sqlCost: cost.options });
  Effect.runSync(harness.instance.db.exec("INSERT INTO notes (id) VALUES (?)", ["n1"]));
  expect(cost.totals().rowsWritten).toBeLessThanOrEqual(1);
});
```

## 4. Faking the Authority Verifier (`HeraTest.authority`)

`HeraTest.authority(spec?)` (`makeTestAuthority`) returns `{ layer, requests, grant, refuse }`. Pass `layer` as a verb's or a route's `authority.verifier`. `spec.verbs` maps an authority verb to `{ grant: { id } }` or `{ refuse: { slug, what? } }`; a verb with no rule is refused `authority-not-granted`, so the fake fails closed. With `spec.credential` set, any other credential is refused `authority-credential-rejected`. `requests` logs each `verify` call as `{ verb, params, command }`, never the credential. `grant(verb, grant?)` and `refuse(verb, slug, what?)` change a verb's answer mid-test.

```ts
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { HeraCli } from "@sibylline-labs/hera/cli";
import { HeraTest } from "@sibylline-labs/hera/testing";

it("runs only on a grant", async () => {
  const fake = HeraTest.authority({ verbs: { "gate:skip": { grant: { id: "use-1" } } } });
  const skip = HeraCli.verb({
    name: "tool gate skip",
    authority: { verb: "gate:skip", credential: () => "a-grant", verifier: fake.layer },
    handler: (_args, ctx, authority) => Effect.sync(() => ctx.stdout(`${authority.grant.id}\n`)),
  });
  expect(await skip.run(undefined, { stdout: () => {} })).toBe(0);
  fake.refuse("gate:skip", "grant-revoked");
  expect(await skip.run(undefined, { stderr: () => {} })).toBe(3);
  expect(fake.requests).toHaveLength(2);
});
```

The same fake guards a route: pass `fake.layer` as `Hera.authedRoute`'s `authority.verifier`, and each `requests` entry's `command` is the route's operation name.

```ts
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { Hera } from "@sibylline-labs/hera";
import { HeraTest, makeTestTenantCtx } from "@sibylline-labs/hera/testing";

it("refuses a guarded route with 403 problem+json", async () => {
  const fake = HeraTest.authority({ verbs: { "gate:skip": { refuse: { slug: "grant-revoked" } } } });
  const skip = Hera.authedRoute({
    name: "Gates.skip",
    method: "POST",
    authority: { verb: "gate:skip", credential: ({ request }) => request.headers.get("x-grant") ?? undefined, verifier: fake.layer },
    handler: (_ctx, authority) => Effect.succeed(authority.grant.id),
  });
  const res = await skip(new Request("http://t/", { method: "POST", headers: { "x-grant": "g" } }), { tenant: makeTestTenantCtx() });
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ code: "forbidden", slug: "grant-revoked" });
  expect(fake.requests[0]?.command).toBe("Gates.skip");
});
```

### Spies (`HeraTest.spy`)

`HeraTest.spy` is [`effect/testing/Spy`](https://effect.website) (stability `unstable`). `HeraTest.spy.make(fn)` records a function's calls; `HeraTest.spy.effect(fn)` also records every run of the Effects it returns. Read them back with `calls`, `args` and `runs`. Create a spy inside the test, or inside `Layer.sync`, so tests never share a history.

```ts
import { HeraTest } from "@sibylline-labs/hera/testing";

const double = HeraTest.spy.make((n: number) => n * 2);
double(2);
HeraTest.spy.args(double); // [[2]]
```

## 5. Capturing Telemetry (`HeraTest.telemetry`)

`HeraTest.telemetry(options?)` (`makeTestTelemetry`) builds a real `HeraTelemetry` wired to an in-memory OTLP host. Everything a production export runs still runs: scrubbing, tail-promotion, OTLP encoding and the POST through `HeraHttp`; only the network is replaced, so a test needs no fetch mock. It returns `{ telemetry, sink, fetch, waitUntil, hook, reports, posts, spans(), logs(), settle() }`. `spans()` and `logs()` decode what was posted, with attributes and the batch's `resource` as plain records. Defaults are `environment: "test"` and `sampling.headRate: 1`; pass `sampling: { headRate: 0 }` to see only what tail-promotion keeps. Any other `HeraTelemetryConfig` field overrides. Pass `hook` to a Hera boundary, or `sink`, `fetch` and `waitUntil` to `HeraAgentTelemetry.make` to capture agent spans through the same host.

It lives only under `@sibylline-labs/hera/testing`: no root, `/core` or `/server` barrel exports it.

```ts
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { HeraTelemetry } from "@sibylline-labs/hera/telemetry";
import { HeraTest } from "@sibylline-labs/hera/testing";

it("exports the failing invocation, scrubbed", async () => {
  const t = HeraTest.telemetry({ sampling: { headRate: 0 } });
  const program = Effect.die(new Error("boom")).pipe(Effect.withSpan("charge"));
  await Effect.runPromiseExit(
    HeraTelemetry.run(t.telemetry, { name: "charge", source: "external", waitUntil: t.waitUntil }, program),
  );
  await t.settle();
  const [span] = t.spans();
  expect(span?.name).toBe("charge");
  expect(span?.resource["deployment.environment.name"]).toBe("test");
  expect(span?.attributes["logfire.exception.fingerprint"]).toMatch(/^[0-9a-f]{16}$/);
});
```

## 6. Faking the Process Runner (`HeraTest.runner`)

`HeraTest.runner(spec?)` (`makeTestRunner`) returns `{ runner, runs, detached, interactive }`. `runner` starts no process. Provide it with `Runner.layer(fake.runner)`, from a verb's `layer` or in the test. The three lists hold the spec of every `run` (and `runPromise`), `spawnDetached` and `runInteractive` call, in order, so a test can assert that a child was started and not awaited. Each mode succeeds by default: exit code 0, no output, a made-up pid. `runInteractive` calls the spec's `onStart` with that pid (4242) before it answers, and a throwing `onStart` fails with `runner-spawn-failed`, as the live runner does. To answer something else, pass a function of the same name that returns an `Effect` of the fields that differ, or fails with an `ErisError`.

```ts
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { HeraCli, Runner } from "@sibylline-labs/hera/cli";
import { HeraTest } from "@sibylline-labs/hera/testing";

it("starts the warm-up and does not wait for it", async () => {
  const fake = HeraTest.runner({ run: () => Effect.succeed({ stdout: "main\n" }) });
  const warm = HeraCli.verb({
    name: "tool warm",
    layer: Runner.layer(fake.runner),
    handler: () => Effect.asVoid(Runner.spawnDetached({ cmd: "tool", args: ["cache", "rebuild"] })),
  });
  expect(await warm.run()).toBe(0);
  expect(fake.detached).toEqual([{ cmd: "tool", args: ["cache", "rebuild"] }]);
  expect(fake.runs).toEqual([]);
});
```

## 7. Deterministic Simulation (`@sibylline-labs/hera/testing/dst`)

> A deployed page (a docs-site demo) imports the same module as `@sibylline-labs/hera/dst`. Import it from there, never from a `testing/*` specifier: house policy bans `testing` exports from deployables. The specifier reaches no `node:*`, `cloudflare:*` or `private/` file, and `test/dst-public-subpath.test.ts` bundles it for a browser and runs it with no `process` global. It adds `shrinkDstPlan`, `simulateDst`, `describeDstFault` and `defaultDstReproCommand` to the named exports.

Races and lost replies rarely show up in a hand-written test. `runDst(suite)` runs a workload under hundreds of seeds. Each seed interleaves the handlers in its own order and injects its own faults, and invariants are checked after every slice. The first failure is shrunk to the few steps that cause it. The same seed always gives the same order, faults and counterexample.

```ts
import { expect, it } from "vitest";
import { assertDstPassed, type DstSuite, runDst } from "@sibylline-labs/hera/testing/dst";

interface Spend {
  readonly op: "spend";
  readonly amount: number;
}
const CAP = 100;

const spends = (atomic: boolean): DstSuite<Spend> => ({
  name: "spend",
  generate: (random) =>
    Array.from({ length: 10 }, (_, i) => ({ actor: `agent-${i % 3}`, message: { op: "spend", amount: random.int(20, 60) } })),
  boot: () => undefined,
  *handle({ storage, step }, { amount }) {
    if (storage.get(`charge:${step}`) !== undefined) return "approved"; // a retry or a duplicate
    const spent = storage.list<number>("charge:").reduce((sum, [, value]) => sum + value, 0);
    if (spent + amount > CAP) return "declined";
    if (!atomic) yield; // another spend can run between the check and the charge
    storage.put(`charge:${step}`, amount);
    return "approved";
  },
  invariants: {
    "no-overspend": (world) => world.node().storage.list<number>("charge:").reduce((sum, [, v]) => sum + v, 0) <= CAP,
  },
});

it("never overspends", () => {
  assertDstPassed(runDst(spends(true)));
  expect(runDst(spends(false)).shrunkCounterexample?.invariantViolated).toBe("no-overspend");
});
```

**Handlers** are generators. A bare `yield` lets other deliveries run, `yield 5_000` sleeps in virtual time, and `yield* dstAwait(promise)` waits for a promise. Writes between two yields are atomic, as they are between two awaits in a Durable Object. Put a `yield` wherever the real code awaits, or the race stays hidden. Return a refusal as a value: a handler that throws fails the run as `handler-threw`. Take time from `context.now()` and randomness from `context.random`. A failure that does not repeat throws, because it cannot be replayed.

**Nodes.** A command's `node` (default `"main"`) names who handles it. Each node has `storage`, which survives a crash, `memory`, which `boot` rebuilds after one, and its own clock. `context.step` is the same number on every copy and retry of a delivery, so it serves as an idempotency key.

| Fault | What happens |
|---|---|
| `delay` | The delivery arrives late |
| `reorder` | It arrives after the step sent next |
| `duplicate` | A second copy arrives, possibly while the first still runs |
| `timeout-after-mutation` | The handler finishes and its writes stay, but the sender sees a timeout and retries |
| `crash` | The node dies at a yield or before the reply. Every delivery running on it is lost and retried after the restart |
| `clock-skew` | The node's clock is off by up to a minute from then on |

A step carries at most one fault, and a quarter of them carry one. Set `faults: { kinds, rate }` to change that, and `retry: false` on a command whose sender never retries. `settled` holds invariants to check once nothing is left to run, such as "every hold was released".

**Replaying a failure.** `assertDstPassed` prints the steps and a command such as `DST_SEED=4207 bun test --dst-seed=4207`. Either half pins every `runDst` in the process to that seed. The variable is there because `bun test` drops flags it does not know before a test can read them, and vitest refuses them: under vitest, run `DST_SEED=4207 vitest run`, and pass `reproCommand` to print that instead. A malformed seed throws. `replayDstPlan(suite, counterexample.plan)` replays the shrunk run alone.

**Options.** `runDst(suite, { seeds: { start, count }, regressionSeeds, reproCommand })` runs 250 seeds from 1 by default, after any `regressionSeeds`. The report has `status`, `seedsRun`, `seedRange`, `regressionSeedsPassed`, `durationMs` and `shrunkCounterexample`.

**Drawn trajectories.** `context.generate(arbitrary)` draws a value inside a handler, such as the tool calls a model asks for. The draws are recorded as a choice stream in `run.choices`, replayed by `replayDstPlan` from `plan.choices`, and shrunk towards 0 after the steps and faults. Build arbitraries with `DstArb` (`int`, `boolean`, `element`, `oneOf`, `array`, `record`, `map`) and put the simplest option first.

```ts
import { DstArb } from "@sibylline-labs/hera/testing/dst";

export const toolCalls = DstArb.array(
  DstArb.record({ tool: DstArb.element(["read", "pay"]), amount: DstArb.int(0, 1_000) }),
  { maxLength: 6 },
);
// in a handler: for (const call of context.generate(toolCalls)) { ... }
```

**Step limits.** A run still going after 20,000 slices violates `quiesces`. A suite whose workload never rests sets `maxSlices`: a run that reaches it stops with `bounded: true`, `settled` is not checked, and the report's `status` is `"bounded"` with the seeds in `boundedSeeds`. That is not a pass: `assertDstPassed` throws unless given `{ allowBounded: true }`, and an attestation reads `fail`.

### Over a Durable Object's storage, or in a browser

The subpath imports nothing from `node:*`, `cloudflare:workers` or effect, so a suite that runs in CI also runs in a page. Storage is the `DoStorage` interface: `makeMemoryDoStorage()` by default, or `makeSqlDoStorage(state.storage)` over a Durable Object's SQLite. Both hold JSON values only. A suite that waits on promises runs with `runDstAsync`; an Effect is one, through `runTest`.

```ts
import * as Effect from "effect/Effect";
import { type DstSuite, dstAwait, makeSqlDoStorage, runDstAsync } from "@sibylline-labs/hera/testing/dst";
import { HeraTest } from "@sibylline-labs/hera/testing/durable-object";

const suite: DstSuite<{ readonly op: "touch" }> = {
  name: "touch",
  generate: () => [{ actor: "a", message: { op: "touch" } }, { actor: "b", message: { op: "touch" } }],
  boot: () => undefined,
  storage: () => makeSqlDoStorage(HeraTest.makeTestDurableObjectState().state.storage),
  onClock: (nowMs) => void HeraTest.setClockSync(nowMs), // the harness clock follows the simulation
  *handle({ storage }) {
    const n = yield* dstAwait(HeraTest.runTest(Effect.succeed(1)));
    storage.put("n", (storage.get<number>("n") ?? 0) + n);
  },
  invariants: { counts: (world) => (world.node().storage.get<number>("n") ?? 0) >= 0 },
};

export const report = await runDstAsync(suite, { seeds: { start: 1, count: 20 } });
```

### 7.1 Obligations (`@sibylline-labs/hera/testing/dst/obligations`)

Six ready-made suites answer a `dst-attestation@1` each, so a pipeline or a browser page can run them and hand the result to a verifier. Each takes `{ seed, count, mode, commitSha?, suiteHash? }`, runs `count` seeds from `seed` and stops at the first failure, shrunk. A failing result carries `reproCommand`, `DST_SEED=<n> bun test --dst-seed=<n>`. The subpath is pure JavaScript, imports no `node:*` module and hashes with its own SHA-256, so it runs where `crypto` and `process` do not exist.

```ts
import {
  runActorTurnFencingDst,
  runCustodyDst,
  runErrandCrashRecoveryDst,
  runExternalWebhookLifecycleDst,
  runPrivateFieldDst,
  runValueConservationDst,
} from "@sibylline-labs/hera/testing/dst/obligations";

const leaks = runPrivateFieldDst({ seed: 1, count: 1000, mode: "vulnerable-post-filter" });
const held = runCustodyDst({ seed: 1, count: 1000, mode: "contained-pipeline" });
const ledger = runValueConservationDst({ seed: 1, count: 1000, mode: "hardened-ledger" });
const fenced = runActorTurnFencingDst({ seed: 1, count: 1000, mode: "hardened-fence" });
const replayed = runErrandCrashRecoveryDst({ seed: 1, count: 1000, mode: "hardened-workflow" });
const followed = runExternalWebhookLifecycleDst({ seed: 1, count: 1000, mode: "hardened-lifecycle" });
console.log(leaks.results[0]?.status, held.results[0]?.status, followed.results[0]?.status); // "fail" "pass" "pass"
```

- **`runPrivateFieldDst`** (`private-field-non-interference`): a differential pair fuzzer. One load puts the same public rows in two worlds that differ only in the fields a caller may not read. Randomized joins (on a private value too), filters, sort keys and pagination cursors then run against both worlds, and the two responses must be bit-identical. `vulnerable-post-filter` reads private fields in every one of those four places and fails, shrunk to a load and one query. `caller-projection` refuses a request that names a private field and passes. `privateFieldSuite({ mode, service })` takes your own `QueryService` to test.
- **`runCustodyDst`** (`custody-taint-and-injection-containment`): a checkout agent whose model obeys every instruction it reads, fed hostile merchant HTML (comment, hidden, entity-encoded, zero-width, markdown, template and base64 payloads) and customers with synthetic canary card, key and cookie strings. Zero canary bytes may reach the model prompt, a log line or a host outside the allowlist (raw, base64, hex, percent-encoded, reversed or re-separated), no request may leave for an unlisted host, and every payment must equal what the customer asked for. `vulnerable-pipeline` fails; `contained-pipeline` passes. `custodySuite({ mode, holes })` opens one stage at a time.
- **`runValueConservationDst`** (`value-conservation`): a wallet ledger of double-entry postings in whole minor units, between a card issuer, a money rail and three merchants. Messages fund it, spend from it on a card, run errands that fill at up to three merchants (the card is held for what filled and captured across them), and pay out over the rail with an FX quote. The kernel delays, reorders, duplicates, crashes and times out the steps, and the twins add partial captures, late and repeated clearings, reversals, expiring quotes and unanswered sends. Per slice: every posting balances and is whole, no balance goes negative, no hold is older than its 96 hour TTL. Once everything is delivered: the ledger agrees with each twin's own record (merchants credited what the network cleared, funding what the rail settled, payouts what it delivered), and nothing is held. A send with no answer is never repeated: the rail is asked whether it holds the transfer. `hardened-ledger` passes; `rounding-bug` (a capture split by `Math.round`), `double-release-bug` (a reversal releases an unchecked hold) and `missing-reconcile-key-bug` (a clearing deduped on its event id, a transfer sent without a key and sent again) each fail shrunk to one step. `valueConservationSuite({ mode, bugs })` opens one hole at a time. The obligation id is `sha256hex('value-conservation\n' + service + '\n' + subject)`, with service `fluid` and subject `ledger` by default (`valueConservationObligationId`). Returned deposits are off: a return after a spend needs a receivable account the fixture does not define.
- **`runActorTurnFencingDst`** (`envoy-actor-turn-fencing`): an actor Durable Object that calls a model before it moves money. Wakes for one intent, over HTTP and the queue, interleave while one waits on the model (the input gate is open there), and the kernel delays, reorders, duplicates and crashes them. A `StepStore` turn fence must reject a turn another turn has overtaken, and the rail must apply at most one mutation per intent. `input-gate-reentry-bug` has no fence and no rail key; `unkeyed-rail-bug` keeps the fence and drops the key, which a crash between the POST and the done mark exposes.
- **`runErrandCrashRecoveryDst`** (`errand-idempotent-crash-recovery`): an errand workflow that writes a reconcile key, charges a money rail under it, acknowledges, waits for the merchant inside a hold TTL, then settles or refunds. The kernel kills and replays it at each suspension. No errand is charged or refunded twice, and each ends `settled`, `compensated` or `aborted` with the rail agreeing. `missing-reconcile-key-bug` writes the key after the POST; `orphaned-hold-bug` never refunds an expired hold.
- **`runExternalWebhookLifecycleDst`** (`external-webhook-lifecycle`): a Durable Object that files items into entities a third party owns (issues in a tracker), hands an entity to an agent whose end a later invocation learns of, and closes it outside. The third party answers 503 or not at all, runs on a clock up to 5 s off the object's, and sends webhooks that are late, repeated, untimed and out of order, echoes of the object's own changes among them, while people close, reopen and retitle entities. `hardened-lifecycle` passes. Each other mode plants one defect:

  | Mode | Defect | Fails on |
  |---|---|---|
  | `dual-clock-watermark` | the object's own clock goes into the watermark that orders external updates | `watermark-is-external` |
  | `cross-invocation-adopt` | filing takes an entity a run holds, because the lock was in memory only | `no-filing-after-leaving-open` |
  | `stale-echo-reopen` | any webhook that shows the entity open reopens it | `settled-stays-settled` |
  | `first-page-shadow` | the lookup reads one page, so an entity it may not use hides the next | `no-mint-past-an-open-entity` |
  | `stuck-run` | a failed or canceled run never gives its entity back | `runs-converge` |
  | `stale-run-release` | a late copy of a run gives back an entity another run holds by now | `a-run-keeps-its-entity` |
  | `stale-run-close` | a run sends its close without asking whether it still holds the entity | `only-the-holder-closes` |
  | `failed-run-settles` | a failed or canceled run settles an entity nobody closed | `settles-only-when-closed-outside` |
  | `early-item-check` | whether an item is filed is asked before the lookup only | `each-item-filed-once` |

  At rest, `mirror-converges` also asks that the object knows what the third party knows. The suite imports no effect, so its lifecycle is a pure compare-and-set over `ENTITY_LIFECYCLE`, a declaration `HeraStateMachine.define` takes as it is. `externalWebhookLifecycleSuite({ mode, storage, funnel })` runs it over your own `LifecycleFunnel`, such as one built on the real machine.
- **`runExternalResourceLifecycleDst`** (`external-resource-lifecycle`): a Durable Object provisioning a two-hop external resource (compute without a pre-create tombstone plus a grant object with commutative revocation tombstones) under wire stalls past timeout, follow-up retries, concurrent cancels, and purges. `hardened-fence` passes. Each mutant plants one defect:
  - `scalar-hold-clear-bug` (a later clean attempt clears an earlier timed-out attempt's drain hold → `no-orphan-compute-after-settle`),
  - `missing-revoke-tombstone-bug` (revoking an unknown id writes no tombstone → `no-late-provision-after-revoke`),
  - `cold-revoke-skip-bug` (revoking on an uninitialised object skips tombstoning → `no-late-provision-after-revoke`),
  - `early-purge-bug` (`purge` wipes storage before open fences drain → `no-purge-while-fence-open`),
  - `missing-hop-recheck-bug` (a multi-hop attempt starts hop 2 after its fence closed → `no-second-hop-after-cancel`).
  `externalResourceLifecycleSuite({ mode, fenceFactory })` also accepts a `ResourceFenceAdapter` backed by the real SQLite `HeraResourceFence`.

A `mode` is a fixture, not a deployment: the obligations prove the fuzzer finds each leak class and stays quiet on the hardened shape, so a verifier can trust a pass.

Every runner also takes `regressionSeeds`: seeds that failed before. They run ahead of the fresh seeds, and each one that passes lands in `regressionSeedsPassed` of the attestation. `DST_OBLIGATION_SUITES` lists the six suites in the mode that must pass (`name`, `kind`, `mode`, `report`, `attest`), so a caller runs them all the same way.

**Mutants.** Every entry of `DST_OBLIGATION_SUITES` names `mutants`: broken variants, each with the invariant that must catch it. `bun run dst:regressions` runs them through `checkDstMutants` and fails when a suite names none, a mutant passes, or it trips another invariant. Add one with each new suite.

**The regression corpus and the nightly deep fuzz.** `dst-regressions.json` at the repository root is `dst-regressions@1`: per suite name, the seeds that exposed a bug (`{ seed, invariant }`), checked in. `parseDstRegressions` validates one (a repeated seed, a negative seed or a missing invariant throws) and `dstRegressionSeeds(corpus, suite)` lists a suite's seeds; both are pure, so the caller reads the file. `bun run dst:regressions` runs every suite with its corpus seeds first and fails unless each seed passed, and CI runs it before typecheck, lint and tests. `.github/workflows/dst-nightly.yml` runs 10,000 fresh seeds per suite each night, starting at a different seed each day, with the corpus first. A failure prints the shrunk trace and writes the `[DST]` issue payload (title `[DST] <suite>:<invariant>`, the repro `DST_SEED=<n> bun test --dst-seed=<n>`, the trace, the corpus line to add) to the `dst-failures-<suite>` artifact. `bun scripts/dst.ts file --from <file>` files it with `LINEAR_API_KEY` and `LINEAR_TEAM_ID`, or adds the seed as a comment on the open issue with the same title; `--dry-run` sends nothing, and `bun scripts/dst.ts file-dry-run` proves the path on a fixture that fails.

### 7.2 Rail twins (`@sibylline-labs/hera/testing/dst/twins`)

A twin is the third party's side of a rail: it answers the calls your adapter makes, owes you webhooks that fall due in virtual time, and misbehaves by seed. It makes no network call and imports no `node:*` module, so it runs in a browser too.

| Twin | You call | It owes you | Faults |
|---|---|---|---|
| `makeCardIssuerTwin` | `purchase` (a cardholder pays), `respond` (your just-in-time decision), `authorization` | `authorization.reversed`, `clearing.posted` | `slow-request`, `timeout-after-approve`, `partial-capture`, `reversal`, `duplicate-clearing`, `mcc-mismatch` |
| `makeMoneyRailTwin` | `quote`, `createTransfer`, `findTransfer`, `receiveDeposit`, over `ach`, `virtual-account` and `usdc` | `transfer.updated`: processing, settled, returned | `delayed-webhook`, `reordered-webhook`, `duplicate-webhook`, `return`, `short-quote`, `no-answer` |
| `makeExternalEntityTwin` | `create`, `get`, `list` (paged) and `mutate` for your own changes; `edit` for someone else's | `entity.updated`, with `updatedAtMs` and `updatedFrom` but no sequence number | `mutation-503`, `lost-request`, `lost-reply`, `late-echo`, `late-webhook`, `duplicate-webhook`, `untimed-webhook` |
| `makeMerchantCheckoutTwin` | `ucp.fetch` or `ucp.callTool`, and `open(url)` for a page to fill and click or call WebMCP tools on | nothing; read `orders()` | `price-jump`, `partial-out-of-stock`, `hostile-content`, `brittle-page`, `no-answer` |

```ts
import type { DstSuite } from "@sibylline-labs/hera/testing/dst";
import { makeCardIssuerTwin } from "@sibylline-labs/hera/testing/dst/twins";

let trueNow = 0;
type Buy = { readonly op: "buy"; readonly id: string; readonly twinSeed: number };

export const suite: DstSuite<Buy> = {
  name: "card-holds",
  generate: (random) => [{ actor: "customer", message: { op: "buy", id: "p1", twinSeed: random.int(0, 0xffff_ffff) } }],
  boot: () => undefined,
  onClock: (nowMs) => { trueNow = nowMs; },
  *handle({ storage, peer }, { id, twinSeed }) {
    const issuer = makeCardIssuerTwin({ storage: peer("issuer").storage, seed: twinSeed, now: () => trueNow, faults: { reversal: 0 } });
    const { request, latencyMs } = issuer.purchase({
      id,
      cardId: "card_1",
      amount: { amount: 4_200, currency: "USD" },
      merchant: { id: "m_1", name: "Lantern Shop", mcc: "5719" },
    });
    yield latencyMs;
    const hold = `hold:${request.authorizationId}`;
    // A second copy of this message must not bring back a hold that has ended.
    if (storage.get(hold) === undefined) storage.put(hold, request.amount.amount);
    issuer.respond(request.authorizationId, "00");
    for (let next = issuer.webhooks.nextDueAtMs(); next !== undefined; next = issuer.webhooks.nextDueAtMs()) {
      yield Math.max(0, next - trueNow);
      for (const { deliveryId, event } of issuer.webhooks.due()) {
        storage.put(`hold:${event.authorizationId}`, 0);
        issuer.webhooks.acknowledge(deliveryId);
      }
    }
    return "done";
  },
  invariants: {},
  settled: { "no-orphaned-hold": ({ node }) => node().storage.list<number>("hold:").every(([, held]) => held === 0) },
};
```

- **State** lives in the `storage` you pass. Give each twin a node of its own, so a crash of your node leaves the rail's record alone. The object itself holds nothing: build it wherever you need it.
- **Time** is `now`. Pass the suite's `onClock` value; `context.now()` carries your node's skew, and a rail does not share it.
- **Randomness** comes from `seed` and the id of each operation, never from the order of calls. One dropped step or one fault turned off leaves every other answer as it was, so counterexamples shrink. `faults` maps a fault to its probability: 0 turns it off, 1 forces it, and the default is 0.15.
- **Webhooks** are pulled: `due()` lists what has fallen due, `acknowledge` ends a delivery, and one you do not acknowledge is offered again. Dedupe transfers on `event.id` and order them by `sequence`. Dedupe clearings on `clearingRef`: a second presentment is a new event.
- **What you are not told.** `respond` returns nothing, because an HTTP answer does not say whether the network read it in time. If it did not, `authorization.reversed` follows with `response-timeout`. A transfer or an order that ends in `no-answer` may exist or not: look it up before you send it again.
- **Two clocks.** `makeExternalEntityTwin` stamps each change on its own clock, and `doClockOffsetMs` sets how far the Durable Object's is ahead of it (negative: behind). Read the object's clock from `doNow()`. `history(id)` lists every version an entity has had: a watermark that holds an `updatedAtMs` not among them came from the wrong clock. This twin and its types are also exported from `@sibylline-labs/hera/testing/dst` and `@sibylline-labs/hera/dst`.
- **Truth for invariants**: `authorizations()`, `transfers()`, `orders()`, and an entity twin's `get` and `history`, are the third party's own record. Compare your ledger with them; do not read them in the handler.

Amounts are whole minor units (`USDC` has six decimals). An adapter interface shaped like the twin's lets the live rail take its place by a change of binding.
