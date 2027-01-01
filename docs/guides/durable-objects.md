# Multi-Tenant Durable Objects (`TenantDurableObject`, `SyncTx`)

`@sibylline-labs/hera/durable-object` (`src/server/durable-object/`) provides the single-tenant Cloudflare Durable Object base class (`TenantDurableObject`), its non-tenant sibling (`KeyedDurableObject`, §6), named jobs on the alarm (`this.jobs`, §7), canonical tenant naming (`orgDoName`, `parseOrgDoName`, `getTenantStub`, and per run `orgRunDoName`, `parseOrgRunDoName`, `getTenantRunStub`), monotonic SQLite migrations under `blockConcurrencyWhile`, synchronous SQLite transactions (`this.db.transactSync` / `this.db.transactWithOutbox` over `SyncTx` effects), an atomic SQLite-backed transactional outbox with composite alarm scheduling, a second outbox that keeps only the latest state of each key (`tx.stageState`, §4), `HeraOutbox.queueSink`, a queue sink that sends in chunks and rejects oversize records, `HeraStateMachine.define`, a declared state graph whose transitions are compare-and-set writes (§9), keyed durable operations that run a chain of external calls to a stored result (`tx.enqueueOperation`, §12), a cache of successful lookups in the object's own SQLite (`HeraDurableCache`, §13), WebSockets that stay open while the object hibernates (`HeraDurableSocket`, §14), and per-statement SQL cost metering with the `hera.sql_hot_query` warn line (§11).

---

## 1. Tenant Naming & Stub Resolution

A tenant Durable Object is named by its `OrgId`, so one instance never mixes state across organizations. `getTenantStub(namespace, orgId, options?)` takes a branded `OrgId` (an unbranded `string` fails to compile), validates it again at runtime, and names the object by the **raw `OrgId`** by default. Pass `useOrgPrefix: true` to name it `org:<orgId>` (`OrgDurableObjectName`, built by `orgDoName`) instead. `options` is `{ jurisdiction?, env?, useOrgPrefix? }`.

```ts
import {
  getTenantStub,
  orgDoName,
  parseOrgDoName,
  OrgId,
} from "@sibylline-labs/hera";

declare const env: { readonly TENANT_DO_NAMESPACE: DurableObjectNamespace };

const orgId = OrgId.make("org_01HZX8VQXZ9K0M1N2P3Q4R5S6T");

// "org:org_01HZX8VQXZ9K0M1N2P3Q4R5S6T"
const name = orgDoName(orgId);

// Parse and validate back into Branded OrgId (or Option.none())
const parsedOrgId = parseOrgDoName(name);

// Named by the raw OrgId, with an optional jurisdiction hint
const stub = getTenantStub(env.TENANT_DO_NAMESPACE, orgId, {
  jurisdiction: "eu",
});

// Named "org:<OrgId>" instead
const prefixedStub = getTenantStub(env.TENANT_DO_NAMESPACE, orgId, {
  useOrgPrefix: true,
});
```

### One object per run (`runKeyed`)

A class configured with `runKeyed: true` is one object per run of an org, named `org:<OrgId>:run:<runKey>` (`OrgRunDurableObjectName`, built by `orgRunDoName`). The org still fills `this.orgId`, the tenant context and the `orgId` log field; `this.runKey` is the run key, and logs carry `doId`, never the run key. Each run has its own SQLite storage and alarm, so `purgeStorage()` on one run leaves every other run of the org intact.

A run key is 1 to 256 printable ASCII characters with no whitespace, and may contain `:`: an `OrgId` holds no `:`, so the first `:run:` after the org ends it. Both are decoded from the object's own name, never from a caller's payload. A run-keyed class refuses `<OrgId>`, `org:<OrgId>`, an empty or invalid run key and a bad org with `TenantIdentityError`; a per-org class refuses a run name the same way, so one class never answers to both forms. `this.runKey` is `undefined` on a per-org object.

```ts
import {
  getTenantRunStub,
  orgRunDoName,
  parseOrgRunDoName,
  OrgId,
  TenantDurableObject,
} from "@sibylline-labs/hera";

export class ResolveRun extends TenantDurableObject.configure({ service: "resolve-run", runKeyed: true }) {}

declare const env: { readonly RUNS: DurableObjectNamespace<ResolveRun> };
const orgId = OrgId.make("org_01HZX8VQXZ9K0M1N2P3Q4R5S6T");

// "org:org_01HZX8VQXZ9K0M1N2P3Q4R5S6T:run:resolve:epic-1:1"
const name = orgRunDoName(orgId, "resolve:epic-1:1");

// Option.some({ orgId, runKey: "resolve:epic-1:1" })
const parsed = parseOrgRunDoName(name);

// The same pair always reaches the same object; the jurisdiction pin works as for getTenantStub
const stub = getTenantRunStub(env.RUNS, orgId, "resolve:epic-1:1", { jurisdiction: "eu" });
```

**Jurisdiction on local workerd.** Local `workerd` throws `Jurisdiction restrictions are not implemented` from `namespace.jurisdiction(...)`. `getTenantStub` and `getTenantRunStub` fall back to the unrestricted namespace only for that error, and only when the `env` you pass holds `HERA_LOCAL_WORKERD` set to exactly `"1"` (a local-development variable, never declared in a `cloudflare.config.ts`). Anything else, including the variable unset, rethrows, so a deployed Worker never falls back. The rethrown error keeps workerd's text, names `HERA_LOCAL_WORKERD=1` and `.dev.vars`, and carries the original as `cause`.

### Pinning a namespace yourself (`withJurisdiction`)

`withJurisdiction(namespace, { jurisdiction, env })` is the pin the two helpers above use, for an object that is not named by an `OrgId` (a singleton, a `KeyedDurableObject`, your own naming scheme). It returns the pinned namespace, or `namespace` itself when `jurisdiction` is omitted, and follows the local-workerd rule above. It is exported from the root, `/server`, `/durable-object` and as `Hera.withJurisdiction`.

```ts
import { withJurisdiction } from "@sibylline-labs/hera/durable-object";

declare const env: { readonly BREAKER: DurableObjectNamespace; readonly HERA_LOCAL_WORKERD?: string };

const breakers = withJurisdiction(env.BREAKER, { jurisdiction: "us", env });
const stub = breakers.get(breakers.idFromName("global"));
```

The raw and the `org:`-prefixed name are different Durable Object IDs, so each namespace should use one scheme consistently.

`OrgId` accepts the canonical `org_<ULID>` and a bare `<ULID>` alias, and never rewrites either. The name addresses the object's stored SQLite, so `org:01HZX8…` and `org:org_01HZX8…` are two different objects: a namespace keeps the form it was created with. Tenant objects created with a bare id are named `org:<ULID>`, which `getTenantStub(ns, orgId, { useOrgPrefix: true })` addresses exactly:

```ts
import { getTenantStub, OrgId } from "@sibylline-labs/hera";

declare const env: { readonly Org: DurableObjectNamespace };

const bareOrg = OrgId.make("01HZX8VQXZ9K0M1N2P3Q4R5S6T");

// idFromName("org:01HZX8VQXZ9K0M1N2P3Q4R5S6T")
const bareStub = getTenantStub(env.Org, bareOrg, { useOrgPrefix: true });
```

> **Fail-Closed Identity Guard**: During `new TenantDurableObject(ctx, env)`, `requireTenantDoOrgId(ctx.id.name)` verifies that `ctx.id.name` is either a raw `<OrgId>` or an `org:<OrgId>` name (either `OrgId` form), and throws `TenantIdentityError` before any migration or query can execute if the name is missing or malformed.

---

## 2. Subclassing `TenantDurableObject` & Synchronous `SyncTx`

Subclass `TenantDurableObject` (or `TenantDurableObject.configure({ service, migrations })`) to declare monotonic SQLite migrations and domain methods. `TenantDurableObject` extends `DurableObject` from `cloudflare:workers`, so workerd exposes a subclass's public methods over Workers RPC (`await env.ORG.getByName(name).hello()`); `test/workerd/tenant-do-rpc.test.ts` observes that on workerd. `ctx` and `env` are public and `readonly`. Outside workerd, `cloudflare:workers` must resolve to the Hera stub (see the [testing guide](testing.md#3-testing-tenantdurableobject-in-memory-maketesttenantdoharness)). `this.db` is a `HeraSqlClient`: `exec` and `query` run single statements, and `transactSync` / `transactWithOutbox` run a generator inside one SQLite transaction. `tx.enqueueOutbox({ type, payload, id?, availableAt? })` stages an outbox record in that same transaction; `ordered: true` also takes the object's next sequence number ([§3](#ordered-enqueues-a-per-object-sequence-ordered-true)).

```ts
import {
  Hera,
  HeraTenantCtx,
  TenantDurableObject,
  type HeraMigration,
  type HeraOutboxRecord,
} from "@sibylline-labs/hera";

const MIGRATIONS: ReadonlyArray<HeraMigration> = [
  {
    version: 1,
    name: "create_orders",
    sql: `
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL
      );
    `,
  },
];

export class OrderTenantDO extends TenantDurableObject.configure({
  service: "orders-do",
  migrations: MIGRATIONS,
}) {
  recordOrder(orderId: string, amountCents: number): Promise<{ id: string; outboxId: string }> {
    const db = this.db;
    return this.runWithTenantCtx(
      Hera.fn("OrderTenantDO.recordOrder")(function* () {
        const ctx = yield* HeraTenantCtx.current;

        // Synchronous SQLite transaction + atomic outbox staging
        return yield* db.transactWithOutbox(function* (tx) {
          yield* tx.exec(
            "INSERT INTO orders (id, org_id, amount_cents) VALUES (?, ?, ?)",
            [orderId, ctx.orgId, amountCents],
          );

          const outboxRecord = yield* tx.enqueueOutbox({
            type: "orders.recorded",
            payload: { orderId, orgId: ctx.orgId, amountCents },
          });

          return { id: orderId, outboxId: outboxRecord.id };
        });
      })(),
    );
  }

  protected override deliverOutboxBatch(records: ReadonlyArray<HeraOutboxRecord>) {
    return Hera.fn("OrderTenantDO.deliverOutboxBatch")(function* () {
      // Deliver batch to downstream queue or RPC sink
      void records;
    })();
  }
}
```

### Lazy storage initialisation & legacy ledgers

Construction writes nothing to an object that has no state, so a read naming a tenant that was never used (a forged claim, a lookup of a fresh id) leaves `sqlite_master` empty and allocates no database.

- **On wake**, under `blockConcurrencyWhile`, an object that already holds `_hera_migrations` (or the configured legacy ledger) is brought to the end of its migrations before it serves a request, so its reads see the current schema. A fresh object is left untouched. Migration descriptors are still validated at construction, so a duplicate version throws from `new`.
- **The first write** creates Hera's own tables (`_hera_migrations`, `_hera_outbox`, `_hera_state_outbox`, `_hera_jobs`, `_hera_job_keys` and the rest) and applies every migration. `transactSync` and `transactWithOutbox` do this inside their own transaction, before your effect runs, so a rolled-back first write rolls the initialisation back too. `db.exec`, a bare `db.enqueueOutbox` and `scheduleDomainAlarm` are write paths as well. A migration that fails on the first write surfaces as that write's `HeraMigrationError`.
- **A migration that fails on wake** makes the constructor throw, so every call to the object fails until a deploy fixes the migration, and nothing is applied. The caller reads a `HeraMigrationError` with `version` and `migrationName`, but not SQLite's text. Hera logs one `hera.entry.defect` line with `entrypoint: "do.migrations"`. Its `error` field holds SQLite's text only if you pass a logger with [`errorMessages: "scrubbed"`](logging.md#keeping-an-errors-reason-errormessages).
- **Reads on an uninitialised object answer empty.** `getAppliedMigrations()` returns `[]`, the outbox and alarm getters return `[]` / `null`, `drainOutbox()` and `drainStateOutbox()` return a zero result, `cancelDomainAlarm()` is a no-op, and `alarm()` writes and arms nothing. `db.query` stays a pure read, so guard reads of your own tables with `this.isInitialized()` or `db.isInitialized()`. `transactSync` is a write path even when its body only reads. A public door that goes through `runDoor` declares this instead ([§10](#doors-that-never-create-storage)):

```ts
import { TenantDurableObject } from "@sibylline-labs/hera";

export class LookupTenantDO extends TenantDurableObject.configure({ service: "lookup-do" }) {
  hasOrders(): boolean {
    // An object that was never written has no tables: answer without touching storage.
    return this.isInitialized();
  }
}
```

- **Re-entrant after a purge.** Once an object reads as initialised, that answer is cached, so a hot object runs no `sqlite_master` probe per transaction or read. `ctx.storage.deleteAll()`, whoever calls it, clears the cache: the object then reads as uninitialised and the next write initialises it again. An initialisation inside a `db.transactSync` that rolls back is never cached. Open transactions through `db.transactSync` / `transactWithOutbox`: an initialisation inside an async `ctx.storage.transaction()` that rolls back after an `await` is not seen.
- **Adopting a pre-Hera ledger.** An object that kept its own ledger declares it with `legacyMigrationLedger: { table: "yak_migrations", versionColumn: "id" }` (`versionColumn` defaults to `version`). When `_hera_migrations` is first created, every version in that table is recorded under the declared migration of the same version and is never re-run, which matters for non-idempotent statements such as `ALTER TABLE ... ADD COLUMN`. Versions the ledger lacks are then applied. A recorded version with no declared migration fails closed with `HeraMigrationError`. The legacy table is left in place.

### A constructor that throws

Hera does not guard your own code in a Durable Object's constructor. What yours throws reaches the caller of the stub with its raw message, on every call until a construction succeeds, and Hera logs nothing. The base constructor cannot catch it, because your code runs after `super()` has returned.

Keep work that can fail out of the constructor, and do it in the method that needs it, where the [entry guards](telemetry.md#durable-object-entries-and-heraentry) apply. If it must run there, catch the error and throw one with a fixed message:

```ts
import { Hera } from "@sibylline-labs/hera";

interface Env {
  readonly ROOM_LIMITS: string;
}

declare const parseLimits: (raw: string) => { readonly maxMembers: number };

export class LimitedRoom extends Hera.TenantDurableObject<Env> {
  readonly limits: { readonly maxMembers: number };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, { service: "limited-room" });
    try {
      this.limits = parseLimits(env.ROOM_LIMITS);
    } catch {
      throw new Error("ROOM_LIMITS is not valid");
    }
  }
}
```

### A `blockConcurrencyWhile` callback that rejects

A callback of `ctx.blockConcurrencyWhile` that rejects makes the platform reset the object, whether you call it in a method or in your constructor. Hera logs it as `hera.entry.defect` with `entrypoint: "do.blockConcurrencyWhile"`. The caller and the runtime's exception record get the fixed message of `HeraBoundaryDefect`, not your error's text.

A `try` / `catch` around the call does not help: the platform resets the object before the `catch` runs. To recover from a failure, catch it inside the callback and return a value. In the in-memory test harness nothing is reset, so there the `catch` does run, and it reads your own error.

---

## 3. Why `SyncTx` Forbids Async Yields

Cloudflare Durable Object SQLite transactions (`storage.transactionSync(...)`) only guarantee atomicity while execution remains synchronous on the single-threaded V8 turn. Yielding an async `Promise` or async `Effect` inside a transaction allows incoming requests to interleave or breaks SQLite rollback guarantees.

`db.transactSync(function* (tx) { ... })` and `db.transactWithOutbox(function* (tx) { ... })` enforce this structurally:
- `tx.exec`, `tx.query`, `tx.enqueueOutbox`, `tx.stageState` and `tx.enqueueOperation` return `SyncEffect` values that execute synchronously inside `storage.transactionSync`. The `SyncTx` namespace (`SyncTx.succeed`, `SyncTx.fail`, `SyncTx.try`, `SyncTx.gen`, ...) builds more of them.
- `hasSqlTable(storage.sql, name)` and `hasSqlTableTx(db | tx, name)` report whether a table exists. The raw form probes `sqlite_master` and never creates storage; the tx form runs through `query`, so inside `transactSync` it sees the same snapshot as the statements around it (and, like any `db` statement, initialises storage first).
- Yielding an async `Effect` (such as `Effect.promise` or `Effect.sleep`) is a compile-time error, because the generator may only yield `SyncEffect`s. If one is forced through anyway, the transaction rolls back and fails with `SyncTxAsyncViolationError`.
- A failed transaction rolls back every statement and every staged outbox record.
- A failed statement is a `HeraSqlError`. Its `reason` holds SQLite's text, which names tables and columns, so no HTTP or RPC reply carries it; log the error to keep it ([how](logging.md#keeping-an-errors-reason-errormessages)).
- `transactWithOutbox` is the form to use when the generator enqueues outbox events. When it commits with at least one record enqueued, state staged (`tx.stageState`, §4) or new operation registered (`tx.enqueueOperation`, §12), `TenantDurableObject` automatically multiplexes the next outbox retry timestamp and any domain alarm (`scheduleDomainAlarm`) into Cloudflare's single `storage.setAlarm(...)` slot. A commit that did none of these leaves the alarm alone. `transactSync` commits the same way but never arms the alarm.

### Ordered enqueues: a per-object sequence (`ordered: true`)

`tx.enqueueOutbox({ ordered: true, ... })` takes the object's next sequence number inside the
enqueuing transaction. The number lives in Hera's `_hera_outbox_seq` row, so it is strictly
increasing per object, survives isolate eviction and restarts, and is never reused: a transaction
that rolls back gives its number back, so the next commit takes it. The returned record carries it
as `seq`. The row's id is `idPrefix` (default `outbox_seq_`) plus the number zero-padded to 16
digits, so it is a stable dedupe key (`event_id`), and `payload` may be a function of the number.
An ordered row's `created_at` never goes below the previous ordered row's, so the drain's
`(created_at, id)` order is sequence order even when the clock steps back. A bare
`db.enqueueOutbox({ ordered: true, ... })` runs in a transaction of its own. An ordered enqueue
cannot name an `id`.

```ts
import { Hera, type HeraSyncTx } from "@sibylline-labs/hera";

export class StreamTenantDO extends Hera.TenantDurableObject.configure({ service: "stream-do" }) {
  append(tx: HeraSyncTx, envelope: { readonly type: string }) {
    return tx.gen(function* () {
      const record = yield* tx.enqueueOutbox({
        ordered: true,
        idPrefix: "stream_",
        type: envelope.type,
        payload: (seq) => ({ ...envelope, seq }),
      });
      return record.seq; // 1, 2, 3 … ; record.id is "stream_0000000000000001", …
    });
  }
}
```

**Moving an existing counter onto it.** A migration that switches a hand-rolled sequence table to
`ordered: true` runs `HeraOutbox.seedSequenceSql(expr)`, which raises the sequence to `expr` and
never lowers it (an empty source reads as 0). Hera's tables exist before your migrations run, so the
seed can run in the same migration list:

```ts
import { HeraOutbox, type HeraMigration } from "@sibylline-labs/hera";

export const SEQ_ONTO_HERA: HeraMigration = {
  version: 9,
  name: "seq_onto_hera",
  sql: [HeraOutbox.seedSequenceSql("(SELECT seq FROM stream_seq WHERE id = 1)")],
};
```

A restore that skips Hera's `_hera_*` tables re-seeds with the restored number,
`tx.exec(HeraOutbox.seedSequenceSql("?"), [restoredSeq])`, or the next ordered enqueue would reuse
a number already sent.

## 4. The Composite Alarm

`TenantDurableObject` and `KeyedDurableObject` multiplex five schedules into Cloudflare's single alarm slot: the outbox, the state outbox (`tx.stageState`, below), the domain alarm (`scheduleDomainAlarm(atMs)`, `cancelDomainAlarm()`, `protected onDomainAlarm(nowMs)`), the named jobs (§7) and the durable operations (§12). Each `alarm()` pass drains the outbox, then the state outbox, runs `onDomainAlarm` when its slot is due, runs the jobs and then the operations that are due, deletes the operations whose retention ended, and re-arms the slot for the earliest next time. A failing `onDomainAlarm` does not stop the due jobs and operations from running in the same pass.

- **The outbox drains in order by default.** With `outboxOrdering: "strict"` (the default), a pass sends only the due prefix of `_hera_outbox` in `(created_at, id)` order. A backed-off row holds back every row written after it, so a stream is delivered in the order it was written. `getNextOutboxRetryAt()` reports the head row's time, since nothing behind it can go first.
- **Independent records.** With `outboxOrdering: "independent"`, a pass sends every due row, still oldest first, so a backed-off row holds nothing behind it, and `getNextOutboxRetryAt()` reports the earliest row's time. Use it when no sink depends on the order the records were written in.
- **Per-record results.** A sink (or a `deliverOutboxBatch` override) may resolve a `HeraOutboxDeliveryReport`, `{ failed: [{ id, reason }] }`. Hera acknowledges every record of the batch the report does not name, and backs off each named one on its own. An id outside the batch is ignored. A sink that resolves nothing acknowledges the whole batch; a sink that fails fails the whole batch.
- **A record that keeps failing is dead-lettered.** Each failed record's `attempts` grows by one. When it reaches `outboxMaxAttempts` (default 20, about an hour of capped backoff at the default delays), the record moves from `_hera_outbox` to `_hera_outbox_dead_letter` and the rows behind it drain. Each move writes one `hera.outbox.dead_lettered` line at error, with the object's `orgId`, the `outboxId`, `type`, `attempts` and the redacted `lastError`, never the payload: alert on it. A failed attempt also writes `hera.outbox.flush_failed` at warn, and its backoff counts from when the delivery failed. A row that another drain acknowledged or moved while this one awaited is left alone.
- **Inspect and replay.** `getDeadLetteredOutboxRecords()` lists the dead letters (`HeraOutboxDeadLetter`, a record plus `deadLetteredAt`). `replayDeadLetteredOutbox(ids?)` moves the named ones, or all of them, back into the outbox with zero attempts, due now and with their original `created_at`, arms the alarm and returns how many it moved. Both are public methods, so an operator can call them over the object's stub. Nothing else removes a dead letter except `purgeStorage()`. A replayed record keeps its id, so consumers that dedupe on it see one delivery.
- **A failing hook stays due.** If `onDomainAlarm` throws, rejects or fails, the pass logs `hera.alarm.defect` and re-arms the domain slot at `now + alarmErrorBackoffMs`, so the next alarm calls the hook again.
- **A failed pass backs off.** A row that is already due does not wake the object again before `now + alarmErrorBackoffMs`, so a storage step that keeps failing does not spin. A row due later than now and sooner than that still wakes it on time, under `alarm()` and `runCompositePass()` alike.
- **The earlier time wins.** When the hook returns a time, a `scheduleDomainAlarm` made while the hook awaited (by a request interleaving with the alarm, say) is never moved later: the slot keeps the earlier of the two.
- **A wake re-arms a lost alarm.** On construction, under `blockConcurrencyWhile`, an initialised object with pending outbox rows, states or a domain slot arms the platform alarm unless one is already set for then or earlier. A failure logs `hera.alarm.rearm_failed`.
- **Every alarm time is at least `now + 1`,** by the clock when the alarm is armed, not when the pass started. workerd refuses `setAlarm(t <= 0)`, so a row due at 0 (from a data migration, for example) still arms a positive alarm.
- **A lost `setAlarm` is logged.** The slot sync after a `transactWithOutbox` commit or a slot change runs inside a `SyncEffect` and cannot await `setAlarm`. A rejection logs `hera.alarm.arm_failed` with the `orgId`, and the next wake re-arms the alarm.
- **A purge ends the pass.** If the hook or the delivery calls `ctx.storage.deleteAll()`, the pass touches storage no further and arms nothing. While the alarm is in flight, a write on the purged object (a `transactWithOutbox` from the hook, or a request that interleaves with it) fails with `HeraSqlError` (`operation: "initialize"`) rather than re-creating every table. Once the alarm returns, the next write initialises the object as usual.

### Long passes, frequent writes and slow jobs

Three options tune the pass. The last two are off by default.

| Option | Default | What it does |
|---|---|---|
| `alarmHandoffMs` | `14 * 60_000` (also the maximum) | How long one `alarm()` invocation waits on its pass before handing it to a later wake |
| `alarmMinDelayMs` | `0`, no floor (at most 14 minutes) | The soonest a durable alarm is armed; earlier work runs from an in-memory timer |
| `alarmJobConcurrency` | `1`, one after another | How many due jobs (§7), then due operations (§12), one pass runs at a time |

A value that is not a finite number takes the default, and one out of range takes the nearest bound.

**Handoff.** Cloudflare ends an `alarm()` invocation after 15 minutes. A pass still running at `alarmHandoffMs` (a delivery or a job stuck on a slow call) logs `hera.alarm.handoff` at warn, arms a fallback wake 15 seconds ahead (or `alarmMinDelayMs`, if longer), and lets `alarm()` return. The pass goes on in the object's memory. The next alarm on that instance joins it, under a new handoff timer, so no handler runs twice. When the pass ends it arms the next time it found. If the object was evicted in between, the fallback wake starts a new pass from the job and operation leases and the pending outbox rows and states, so keep handlers idempotent. If the fallback cannot be armed, `alarm()` rejects and Cloudflare retries it.

**Floor.** Each `setAlarm` is a storage write. With `alarmMinDelayMs: 5_000`, a burst of writes arms the durable alarm once, 5 seconds ahead, and later writes that this wake already covers do not arm it again. Work due sooner still runs on time while the object stays in memory, from one timer set for the earliest of it. An eviction drops the timer, and the durable alarm then runs the work at the floor. The early pass is Hera's own: it does not go through an `alarm()` override.

### The latest state of a key (`tx.stageState`)

The outbox above keeps every event and gives up on one after `outboxMaxAttempts`. That is wrong when a receiver only needs to end up with the current value (a run's status, a usage total): a long outage would strand it on an old one. `tx.stageState({ channel?, key, payload, availableAt? })` keeps one pending row per `(channel, key)`, always the newest, and retries it until the receiver takes it.

```ts
import { Effect } from "effect";
import { type HeraStateOutboxRecord, TenantDurableObject } from "@sibylline-labs/hera";

interface Env {
  readonly RUNS: { applyState(key: string, version: number, payload: unknown): Promise<void> };
}

export class RunTenantDO extends TenantDurableObject.configure<Env>({
  service: "run-do",
  migrations: [{ version: 1, name: "001_runs", sql: "CREATE TABLE runs (id TEXT PRIMARY KEY, state TEXT NOT NULL)" }],
}) {
  settle(runId: string): Promise<void> {
    return this.runWithTenantCtx(
      this.db.transactWithOutbox(function* (tx) {
        yield* tx.exec("INSERT OR REPLACE INTO runs (id, state) VALUES (?, 'settled')", [runId]);
        yield* tx.stageState({ channel: "runs", key: runId, payload: { state: "settled" } });
      }).pipe(Effect.asVoid)
    );
  }

  protected override async deliverStateOutboxBatch(records: ReadonlyArray<HeraStateOutboxRecord>) {
    const failed: Array<{ channel: string; key: string; reason: unknown }> = [];
    for (const { channel, key, version, payload } of records) {
      await this.env.RUNS.applyState(key, version, payload).catch((reason: unknown) => {
        failed.push({ channel, key, reason });
      });
    }
    return { failed };
  }
}
```

- **One row per key.** A later `stageState` for the same `(channel, key)` replaces the payload, takes a new version and starts again at zero attempts. `channel` defaults to `default`. With no `availableAt` the row is due now, or when it already was if that is sooner. An explicit `availableAt` replaces the pending time, so repeated writes can push a send back.
- **Versions only grow.** Each `stageState` takes the object's next version in the same transaction, and a rollback gives it back. Versions go on growing after a delivery deletes the row and across restarts, so a receiver should store the version and ignore any that is not greater. Delivery is at least once: a slow pass or an eviction can send a version twice. `purgeStorage()` starts the versions again at 1. A receiver that already compares some other number (a timestamp, say) needs a new column for these.
- **A newer state is never lost to an older delivery.** A delivered or failed row is settled only if it still holds the version that was sent. A state staged while the sink was running stays due and goes out on the next pass.
- **Delivery.** Override `deliverStateOutboxBatch`, or pass it as an option that also receives `{ env, orgId, logger }`. It gets at most `outboxBatchSize` due states, longest due first; a backed-off key holds back no other. Resolve nothing to acknowledge them all, or `{ failed: [{ channel, key, reason }] }` to back off only those. A sink that fails backs off the whole batch, and so does having no sink.
- **No dead letter.** A failed state is retried for ever, on `stateOutboxBackoff` (1 second doubling to 300 seconds by default), counted from when the delivery failed. Each pass with a failure logs `hera.state_outbox.flush_failed` at warn. Once a version has failed `stateOutboxAlertAfterAttempts` times (default 20), each such pass also logs one `hera.state_outbox.stalled` at error, with the `stalledCount` and the most-attempted state's `channel`, `key`, `version`, `attempts` and redacted `lastError`: alert on it. The payload is never logged, but the key is, so keep secrets out of it. A new write resets the count, so a key written more often than it is retried logs only the warning.
- **Use it inside `transactWithOutbox`,** which arms the alarm for it. A state staged in a plain `transactSync` waits for the next arm or wake.
- **Inspect and drain.** `getPendingStateOutboxRecords()` lists the pending states, and `drainStateOutbox()` runs one pass. In tests, `HeraTest.inspectStateOutbox(target?)` reads them from a harness.

An object that existed before this feature gains the two tables on its next wake.

## 5. Sending the Outbox to a Queue (`HeraOutbox.queueSink`)

Each drain pass hands its batch to the `deliverOutboxBatch` sink and acknowledges the batch when the sink succeeds (less any records its report names), or backs it off when it fails (§4). `HeraOutbox.queueSink(options)` builds a sink for a Cloudflare Queue. Pass it as the `deliverOutboxBatch` option, so you don't need to override the method:

```typescript
import * as Effect from "effect/Effect";
import { Hera, HeraOutbox } from "@sibylline-labs/hera";

interface Env {
  readonly EVENTS: Queue; // any `OutboxQueueBinding`: a Workers `Queue` is one as it is
}

export class OrgDO extends Hera.TenantDurableObject.configure<Env>({
  service: "accounts",
  migrations: [],
  outboxBatchSize: HeraOutbox.QUEUE_LIMITS.maxMessages,
  deliverOutboxBatch: HeraOutbox.queueSink({
    binding: (env: Env) => env.EVENTS, // the default is env.EVENTS
    encode: (record) =>
      Effect.succeed({
        body: record.payload,
        bytes: HeraOutbox.utf8Bytes(record.payloadJson),
        contentType: "json" as const,
      }),
    onOversize: ({ record, bytes, limit }) =>
      Effect.logError("events.append_rejected", { type: record.type, bytes, limit }),
  }),
}) {}
```

- **Encoding.** `encode(record)` returns the message `body`, its UTF-8 `bytes` and an optional `contentType`. By default the sink sends `record.payload`, sized from `record.payloadJson`. If `encode` fails, the whole batch fails and backs off.
- **Chunking.** The sink sends records in drain order. It splits them into `sendBatch` calls inside `limits`, and waits for each call to finish before it starts the next. `limits` defaults to `HeraOutbox.QUEUE_LIMITS`, which holds Cloudflare Queues' published limits: 100 messages, 256,000 bytes per batch, 128,000 bytes per message, and 100 bytes of metadata counted against each message. The sink measures size in UTF-8 bytes (`HeraOutbox.utf8Bytes`) because the queue counts bytes, not UTF-16 units.
- **Oversize records.** When a single record is larger than one message can hold, the sink rejects it. The other records are still sent. The rejected record is acknowledged with its batch: the event is dropped, and the state change that wrote it stays. Hera logs `hera.outbox.event_rejected` at error, with the `orgId`, `outboxId`, `type`, `bytes` and `limit` but never the payload, and then calls `onOversize`. If `onOversize` fails, Hera logs `hera.outbox.on_oversize_failed` and the batch still goes ahead. `onOversize` can run more than once for the same record: when a later send in its batch fails, the whole batch is retried.
- **Failures.** If the binding is missing, or if any `sendBatch` call rejects, the batch fails and backs off. Chunks that went out before the failure are sent again on the retry, so delivery is at-least-once and consumers dedupe on the event id.
- **Trace context (`trace: true`).** Every outbox row stores the W3C `traceparent` of the span that enqueued it (`record.traceparent`, absent outside a span), and its `requestId` falls back to the request id of the Hera ctx in scope when the event names none; a write inside `transactWithOutbox` sees the caller's span and ctx. With `trace: true`, the sink sends a record that carries either as `{ __heraTrace: { v: 1, traceparent?, requestId? }, payload }`, which `Hera.queueConsumer` unwraps and links to the producer's trace ([guide](workers-and-routes.md#3-queue-consumers-heraqueueconsumer)). Leave it off while any consumer of the queue is not `Hera.queueConsumer`: the default sends the bare payload. `trace` is ignored when you pass `encode`. Objects created before the column existed gain it on their next wake; their earlier rows keep no `traceparent`.
- **The default sink.** A `TenantDurableObject` with no `deliverOutboxBatch` uses the same sink against `env.EVENTS`. It sends Hera's record body, `{ id, orgId, type, payload, requestId, createdAt }`.
- **Org on every line.** A `TenantDurableObject`'s `this.logger` is bound to `this.orgId`, so every line it writes (alarm and outbox failures such as `hera.alarm.arm_failed`, `hera.alarm.rearm_failed` and `hera.outbox.flush_failed` included) carries it in `org_id`, even off a request. A `KeyedDurableObject` binds none.
- **Sink context.** Every sink receives `(records, { env, orgId, logger })`, so a sink you write yourself can reach the object's `env` and logger.
- **Declaring the flow.** `queueSink` takes no flow of its own. To put the object's events on the graph, declare a producer flow with `Hera.defineEventProducer({ queue, emits })` as a module-level `const` in a file the service owns (the object's module is fine): `@sibylline-labs/pragma` reads it statically by callee name, wherever it sits. The consuming Worker passes its `Hera.defineEventConsumer` flow to `Hera.queueConsumer({ flow })` ([guide](workers-and-routes.md#declared-event-flows-heradefineeventproducer-heradefineeventconsumer-heraqueueproducer)).

---

## 6. Keyed Durable Objects (`KeyedDurableObject`)

A Durable Object that is not per-org (a token pointer, a device code, an estate-wide registry) extends `KeyedDurableObject` instead. It has the same lazy migrations, `this.db`/`SyncTx`, logger, outbox, composite alarm and jobs as `TenantDurableObject`, without the `orgId` requirement: its identity is `this.key`, `ctx.id.name` decoded by the `key` option.

- The default codec accepts any non-empty name and throws `DurableObjectKeyError` (`invalid_subject`) for an anonymous id. Pass `key` (a `HeraKeyCodec`) to narrow it to a branded or template-literal type. A codec refuses a name by answering `Option.none()`, by answering a `Result` that failed with `DurableObjectKeyError`, or by throwing that error. The constructor then throws `DurableObjectKeyError` and writes nothing; for a `None` its reason is fixed and never quotes the name.
- `this.db` is a `HeraKeyedSqlClient` and its tx handle a `HeraKeyedSyncTx`: the tenant shapes without `orgId`.
- An outbox record's `orgId` field holds the object's key.
- Log lines carry `doId` (`ctx.id.toString()`), never the key, since a key can be a token hash.
- Both bases extend `HeraDurableObjectBase`, so `HeraTest.triggerAlarm`, `HeraTest.inspectOutbox` and `HeraTest.inspectStateOutbox` drive either one.

```ts
import * as Option from "effect/Option";
import { Hera, KeyedDurableObject } from "@sibylline-labs/hera";

class EstateRegistry extends Hera.KeyedDurableObject.configure({
  service: "events-registry",
  migrations: [{ version: 1, name: "001_orgs", sql: "CREATE TABLE orgs (org_id TEXT PRIMARY KEY)" }],
}) {}

type TokenHashName = `tokhash:${string}`;

class TokenPointer extends KeyedDurableObject.configure<Record<string, unknown>, TokenHashName>({
  service: "token-pointer",
  key: (rawName) =>
    rawName?.startsWith("tokhash:") === true ? Option.some(rawName as TokenHashName) : Option.none(),
}) {}
```

## 7. Named Jobs (`this.jobs`, `static jobs`)

A class declares its timed jobs as `static jobs`, and `this.jobs` schedules them by name. Rows live in `_hera_jobs` in the object's own SQLite, and they share the composite alarm (§4). A handler takes `(nowMs, self, keys)` and answers the next time it is due, or `null` when it is done. It may return an `Effect`, a `Promise` or a plain value. `keys` is empty unless the job has [keyed rows](#keyed-jobs-one-job-many-schedules).

| Call | Effect |
|---|---|
| `jobs.schedule(name, atMs \| cron)` | Due at the earlier of the stored time and the new one. A cron string (5 or 6 fields, UTC) also re-arms the job to its next tick after every run. |
| `jobs.ensure(name, atMs \| cron)` | Writes only when the job holds no row, so a waiting or backed-off job keeps its time. |
| `jobs.cancel(name)` | Drops the row. |
| `jobs.adoptDomainAlarm(name)` | Moves the domain-alarm slot (`scheduleDomainAlarm`) onto the job: due at the earlier of the slot and the stored time, and the slot cleared, in one transaction. With no slot it writes nothing and does not initialise an empty object. |
| `jobs.runNow(name)` | Runs the job once, now ([below](#running-a-job-now-jobsrunnow)). |
| `jobs.nextAt(name)`, `jobs.earliestAt()` | Read the due times. |

`schedule`, `ensure`, `adoptDomainAlarm` and `cancel` return `SyncEffect`s, so they compose inside `db.transactSync` and roll back with it. An unregistered name, a cron that does not parse, or a non-finite time fails with `HeraJobError` and writes nothing.

**Moving off `onDomainAlarm`.** A live object can still hold a domain slot the previous build armed. Once the new build no longer overrides `onDomainAlarm`, that slot would fire into the empty default hook and the work would wait until something else armed the job. Call `this.jobs.adoptDomainAlarm("<job>")` on wake (or inside the first `transactSync` of the new code path) so the slot's time becomes the job's. It is idempotent: a second call finds no slot.

The semantics:

- **A run holds a lease.** Before a job runs, its row is set due at `now + alarmErrorBackoffMs` with its generation marked leased. A handler that fails is logged as `hera.jobs.failed` and comes back after the backoff, and the jobs after it still run. An object that stops mid-job brings the job back the same way.
- **A schedule during a run is kept.** A `schedule` that lands while the handler awaits moves the generation off the lease, and the handler's answer is merged with it (the earlier time wins). A `cancel` during the run stays cancelled.
- **Jobs due together run in order** of due time, then name. One pass runs the jobs that were due when it started, one after another. With `alarmJobConcurrency: n` it starts them in the same order, up to `n` at a time, so a job waiting on a slow call does not hold up the rest. Each job keeps its own lease, answer and failure.
- **A row no handler is registered for** (written by another build) is logged as `hera.jobs.unknown` and deleted.
- **A purge during a job** ends the pass. Nothing is written and no alarm is armed.

```ts
import * as Effect from "effect/Effect";
import { Hera, type HeraJobRegistry, type HeraJobScheduler } from "@sibylline-labs/hera";

class DeviceCode extends Hera.KeyedDurableObject.configure({ service: "device-code" }) {
  static readonly jobs = {
    expire: (_nowMs: number, self: DeviceCode) =>
      Effect.sync(() => {
        self.expired = true;
        return null;
      }),
    sweep: () => Effect.succeed(null),
  } satisfies HeraJobRegistry<DeviceCode>;
  declare readonly jobs: HeraJobScheduler<keyof typeof DeviceCode.jobs>;

  expired = false;

  start(expiresAt: number) {
    return this.db.transactSync(function* (tx) {
      yield* tx.exec("SELECT 1");
    }).pipe(
      Effect.andThen(this.jobs.schedule("expire", expiresAt)),
      Effect.andThen(this.jobs.ensure("sweep", "0 * * * *")),
    );
  }
}
```

### Keyed jobs: one job, many schedules

A job name holds one due time and one cron. When the same work runs on a schedule per customer, probe or installer, give each its own key. Keyed rows live in `_hera_job_keys`, and an object made before that table existed gains it when it next wakes.

| Call | Effect |
|---|---|
| `jobs.schedule(name, key, atMs \| cron)` | `schedule`, for one key: its own due time and its own cron. |
| `jobs.ensure(name, key, atMs \| cron)` | `ensure`, for one key. |
| `jobs.cancel(name, key)` | Drops that key's row. The other keys stay armed. |
| `jobs.nextAt(name, key)` | That key's due time, or `null`. |
| `jobs.rows(name)` | Every key of the job as `{ key, dueAt, cron }`, in order of due time then key. |

```ts
import { Hera, type HeraJobRegistry, type HeraJobScheduler } from "@sibylline-labs/hera";

class Sweeps extends Hera.KeyedDurableObject.configure({ service: "sweeps" }) {
  static readonly jobs = {
    sweep: async (_nowMs: number, self: Sweeps, keys: ReadonlyArray<string>) => {
      for (const installer of keys) await self.sweep(installer);
      return null;
    },
  } satisfies HeraJobRegistry<Sweeps>;
  declare readonly jobs: HeraJobScheduler<keyof typeof Sweeps.jobs>;

  install(installer: string, cron: string) {
    const { jobs } = this;
    return this.db.transactSync(function* () {
      yield* jobs.cancel("sweep", installer);
      yield* jobs.schedule("sweep", installer, cron);
    });
  }

  async sweep(_installer: string): Promise<void> {}
}
```

- **One run gets every due key.** A pass calls the handler once per job name, with the keys due when the pass started, in order of due time then key. The keys are leased together when that run starts, so a key cancelled earlier in the pass is not in it.
- **The answer holds for every key of the run.** A key with a cron comes back at the earlier of the answer and its own next tick. A key with no cron comes back at the answer, and is dropped on `null`.
- **A failed run brings all its keys back** after the backoff, so keep the work for each key idempotent. To retry one key, catch its failure and call `jobs.schedule(name, key, atMs)` from the handler: the key comes back at that time or after the backoff, whichever is first.
- **To change a key's cron, cancel it and schedule it again**, as `install` does. `schedule` alone never moves a row later, so the key would still fire once at its old time.
- **The job's own row is separate.** `jobs.schedule(name, when)` and `jobs.cancel(name)` never touch a key, and the job's own row runs in a call of its own, with no keys. With `alarmJobConcurrency` above 1 the two calls can overlap.
- **A log line carries how many keys a run had**, never the keys.

### Running a job now (`jobs.runNow`)

`jobs.runNow(name)` runs a job's handler once, at once, for an operator who will not wait for the next tick. It is the alarm's own path: the row is leased, the handler runs, and the row settles. So a cron job due tomorrow runs now and is still due tomorrow.

- It returns an `Effect` that ends when the run does, not a `SyncEffect`, so it cannot run inside `transactSync`.
- It fails with `HeraJobError` when the name is not registered, when the job is already running in this object, and when the handler fails. A failed run is also logged as `hera.jobs.failed` and retried by the alarm after the backoff.
- The answer counts as it does on the alarm. A one-off time that was still waiting is used up by the run, so a handler that needs it answers it again.
- A job that holds no row runs too, and keeps a row only if it answers a time. Like `schedule`, it initialises an empty object; put it behind a [non-creating door](#doors-that-never-create-storage) if a mistyped object name must not.
- It takes no key. `jobs.schedule(name, key, Date.now())` brings one key forward, and the alarm runs it.

**Who may call it is your decision.** `runNow` checks no caller and no scope, and any registered name runs. If you expose it over RPC or a route, authorise the caller there, and accept only the job names an operator needs:

```ts
import { Hera, type HeraJobRegistry } from "@sibylline-labs/hera";
import * as Effect from "effect/Effect";

class Org extends Hera.TenantDurableObject.configure({ service: "org" }) {
  static readonly jobs = {
    export: () => Effect.succeed(null),
    deletion: () => Effect.succeed(null),
  } satisfies HeraJobRegistry<Org>;

  /** Only the operator route calls this, after it has checked the caller's scope. */
  runExportNow(): Promise<void> {
    return this.runWithTenantCtx(this.jobs.runNow("export"));
  }
}
```

## 8. The Alarm Owner (`AlarmDriver`) and Purging (`purgeStorage`)

Every arm, read and clear Hera makes on the platform alarm goes through the object's `AlarmDriver`
(`set(atMs)`, `get()`, `clear()`). The default, `StorageAlarmDriver`, is the platform alarm itself, so
a DO that does not override anything behaves exactly as §4 describes. The `hera-alarm-via-driver` lint
rule keeps every other module in `src/` off `ctx.storage.setAlarm` / `getAlarm` / `deleteAlarm`. In a
consumer, schedule work with `this.jobs` or `scheduleDomainAlarm`, never the platform alarm.

### Handing the alarm to another owner (an `agents` `Lifecycle`)

A host whose platform alarm belongs to something else, such as an `agents` `Lifecycle` that re-arms the
alarm from its own job queue, runs Hera's composite pass as one host job:

1. Override `createAlarmDriver()` with a driver over that owner. For a Lifecycle, it keeps a single host
   job (`push({ id, fn, time })`, `get(id)?.time`, `cancel(id)`). The base resolves the driver once, on
   first use after construction, so it may read the subclass's own fields.
2. Override `alarm()` to delegate (`await this.lifecycle.alarm()`). `Lifecycle.install(this)` keeps a
   handler the host already has, and Hera's `alarm()` is on the prototype.
3. From the host job, call `runCompositePass()` and return its answer: `{ rescheduleAt: nextAt }`, or
   nothing when it is `null`.

```typescript
import { Lifecycle } from "agents/lifecycle";
import { type AlarmDriver, TenantDurableObject } from "@sibylline-labs/hera";

const COMPOSITE_JOB = "hera:composite";

export class AgentsTenant extends TenantDurableObject.configure({ service: "agents", migrations: [] }) {
  readonly lifecycle = Lifecycle.install(this);

  protected override createAlarmDriver(): AlarmDriver {
    const jobs = () => this.lifecycle.jobs;
    return {
      set: async (atMs) => {
        await jobs().push({ id: COMPOSITE_JOB, fn: COMPOSITE_JOB, time: atMs });
      },
      get: async () => jobs().get(COMPOSITE_JOB)?.time ?? null,
      clear: async () => {
        await jobs().cancel(COMPOSITE_JOB);
      },
    };
  }

  override async alarm(): Promise<void> {
    await this.lifecycle.alarm();
  }

  async onJob({ job }: { readonly job: { readonly fn: string } }) {
    if (job.fn !== COMPOSITE_JOB) return undefined;
    const nextAt = await this.runCompositePass();
    return nextAt === null ? undefined : { rescheduleAt: nextAt };
  }

  protected override async beforePurge(): Promise<void> {
    await this.lifecycle.dispose();
    await this.lifecycle.disableAlarms();
  }
}
```

`runCompositePass()` is `protected`, so Workers RPC never reaches it. It runs the pass `alarm()` runs
at the object's own clock, with the same invariants, tenant context and lazy-init guard. It arms
nothing. It answers the next wake: the earlier of the time the pass would have armed and the composite
time still pending once it settles. It answers `null` when nothing is pending, or when storage was
purged during the pass. Slot syncs are deferred while it runs, and the answer covers them.
A pass that outlives `alarmHandoffMs` (§4) answers its fallback wake instead, and the next call joins it.
The answer is not raised to `alarmMinDelayMs`: the floor binds the driver's `set`, and the host owns this wake.
This matters because a Lifecycle discards a job's `{ rescheduleAt }` when the same job is pushed again
during its dispatch.

Reverting is dropping the override: on its next wake, an object re-arms the platform alarm from
SQLite, because the composite time lives there and not in the driver.

### `purgeStorage()`

`purgeStorage()` is single-flight and idempotent per Durable Object instance: a concurrent call joins
the in-flight purge, and a later call on an already-purged instance shares its outcome without
touching dropped tables or arming a second reset (`isPurging()` is true while the purge is in flight
and resets if `beforePurge()` fails). It empties the object, in order:

1. it cancels the in-memory alarm timers (§4) and clears the driver's alarm, so a failure after this
   point leaves nothing to wake and a retry finishes;
2. it runs `protected beforePurge()` (an Effect, a Promise or nothing), the host's teardown. A failure
   rejects the purge with the data intact and no alarm armed, so the caller must retry;
3. it marks the object purged, with no await before the next step: from here `this.db` refuses every
   statement (`exec`, `query`, `enqueueOutbox`, `transactSync`, `transactWithOutbox`) with a
   `HeraSqlError`, the transaction check running inside `transactionSync`, and nothing re-initialises
   the storage. A request that awaited across the purge (a `fetch`, a cross-DO RPC) so cannot
   re-create the tables the purge empties. `beforePurge` runs before the mark, so a host draining its
   in-flight writes there still writes. A host with its own refusal (a 404 or 409) reads the
   protected `isPurging()` / `isPurged()` before touching `this.db`;
4. it calls `ctx.storage.deleteAll()`. A failure rejects the purge, and `afterPurge` does not run;
5. it runs `protected afterPurge()` (an Effect, a Promise or nothing), where the object tells others
   that its storage is gone. The purge waits for it, for 10 seconds at most;
6. it calls `ctx.abort("hera.purge")` on the next macrotask, after a failed `deleteAll()` too, so the
   caller's retry reaches a fresh instance and runs in full.

The reset waits because a synchronous `ctx.abort()` rejects the RPC caller, and a purge door that
retries on failure would then never settle. The next call reaches a fresh, uninitialised instance.

Use `afterPurge` for the record another object keeps of this one. Marked in `beforePurge`, that record
would say "gone" while a failed delete or an eviction left the storage behind:

```typescript
import { DurableObject } from "cloudflare:workers";
import { TenantDurableObject } from "@sibylline-labs/hera";

export class RunIndex extends DurableObject {
  async forget(orgId: string): Promise<void> {
    await this.ctx.storage.delete(orgId);
  }
}

interface Env {
  readonly INDEX: DurableObjectNamespace<RunIndex>;
}

export class RunTenant extends TenantDurableObject.configure<Env>({ service: "runs", migrations: [] }) {
  protected override afterPurge(): Promise<void> {
    return this.env.INDEX.getByName("runs").forget(this.orgId);
  }
}
```

- `this.db` and `this.jobs` refuse here, as from step 3. Do not write `ctx.storage` directly: it would
  outlive the purge.
- A hook that throws, fails or runs past the 10 seconds does not fail the purge, because the storage is
  already gone. It logs `hera.purge.after_purge_failed`, and the reset goes ahead.
- Make it idempotent, and let the other object cope without it: an eviction after the delete skips the
  hook, and purging the object again runs it again.

## 9. State Machines (`HeraStateMachine.define`)

A table whose rows move through a lifecycle (`open` → `answered`) declares that graph once, and every
write to its state column goes through the machine. Exported from `@sibylline-labs/hera` and
`@sibylline-labs/hera/durable-object`.

```ts
import { Hera, HeraStateMachine } from "@sibylline-labs/hera";

export const TICKETS = HeraStateMachine.define({
  table: "tickets",
  pk: "id",
  column: "state",
  states: ["open", "snoozed", "answered", "withdrawn"],
  initial: ["open"],
  terminal: ["answered", "withdrawn"],
  transitions: { open: ["snoozed", "answered", "withdrawn"], snoozed: ["open", "withdrawn"] },
});

class TicketDesk extends Hera.KeyedDurableObject.configure({
  service: "ticket-desk",
  migrations: [
    {
      version: 1,
      name: "001_tickets",
      sql: "CREATE TABLE tickets (id TEXT PRIMARY KEY, state TEXT NOT NULL, notice TEXT, version INTEGER NOT NULL DEFAULT 0)",
    },
  ],
}) {
  open(id: string) {
    return this.db.transactSync((tx) => TICKETS.insert(tx, { id, state: "open" }));
  }

  answer(id: string) {
    return this.db.transactWithOutbox(function* (tx) {
      const moved = yield* TICKETS.transition(tx, id, {
        from: ["open"],
        to: "answered",
        set: { notice: "pending" },
      });
      if (moved.matched) {
        yield* tx.enqueueOutbox({ type: "ticket.answered@1", payload: { id } });
      }
      return moved.matched;
    });
  }
}
```

**What the compiler refuses.** `define` fails `tsc --noEmit`, with the error on `transitions` naming
the state, when:

- a state is neither initial nor the target of a transition (`HeraStateMachine: unreachable state`);
- a non-terminal state has no outgoing transition, or an empty one (`HeraStateMachine: non-terminal state with no exit`);
- `initial`, `terminal`, a transition key or a target names a state outside `states`.

On the machine, `transition` refuses a `from → to` pair the graph lacks, an empty `from`, a `set` that
names the state column or a key column (in any case: SQLite resolves `STATE` to `state`), a `set`
whose keys are not known at compile time (a `Record<string, …>`), a composite key of the wrong
length, a `where` that is empty or carries a runtime value (`string` or a template literal type such
as `` `${string} OR 1=1` ``), and a `db` passed where a transaction handle is expected. `insert`
refuses a row whose state is not initial, or that spells the state column twice. `define` refuses
a state column that is also a key column.

**What runs.** `transition(tx, key, { from, to, where?, params?, set? })` is one statement inside
the caller's transaction:

```sql no-check
UPDATE "tickets" SET "state" = ?, "notice" = ? WHERE "id" = ? AND "state" IN (?) RETURNING "id"
```

It resolves `{ matched, count }`, the rows it moved, counted from `RETURNING` (on workerd, a
cursor's `rowsWritten` also counts index writes). A row that already left `from` is not touched and
the result is `{ matched: false, count: 0 }`: the caller lost the race and decides what that means.
`insert(tx, row)` is `INSERT INTO "<table>" (…) VALUES (…)`. `tombstone(tx, row)` writes a declared **terminal** state with `INSERT INTO "<table>" (…) VALUES (…) ON CONFLICT(<pk>) DO NOTHING RETURNING <pk>`, resolving `{ inserted }`: use it when a revocation or cancellation can arrive before the initial insert, so the terminal row persists without overwriting an existing live row. Identifiers are checked against
`[A-Za-z_][A-Za-z0-9_]*`, compared case-insensitively and quoted; every value is a bound parameter.
`where` is a literal SQL fragment ANDed into the `WHERE` as `(<where>)`; it must be one balanced
predicate (no `;`, comments, or a `)` that closes the wrapper) whose only placeholders are bare `?`
(no `?1`, `:name`, `@name` or `$name`), and its `?` values go in `params`, which bind only with a
`where`.

**Composite keys.** `pk: ["team_id", "slot"]` addresses a row by every key column, and `key` is a
tuple of the same length: `MACHINE.transition(tx, ["team_1", "default"], { … })`.

**Cycles and stale callers.** A graph with a cycle (`open → snoozed → open`) can bring a row back to
a `from` state. A caller that read the row before an `await` and transitions after it should guard on
a version column, so its stale write matches nothing:

```ts no-check
TICKETS.transition(tx, id, {
  from: ["open"],
  to: "snoozed",
  where: "version = ?",
  params: [readVersion],
  set: { version: readVersion + 1 },
});
```

**Untyped callers.** `define` repeats every declaration check at run time and throws
`HeraStateMachineError` (`internal_error`) when the module loads. A call that bypassed the types (an
illegal pair, a bad key, a non-initial insert, a case-variant spelling of the state or key
column, an unbalanced `where`) dies with `HeraStateMachineError` inside the
transaction, which rolls back everything the transaction wrote.

The declared graph stays readable on the machine (`table`, `pk`, `column`, `states`, `initial`,
`terminal`, `transitions`, all frozen), and the `define({ … })` literal is what static tooling reads.

## 10. Plain-Stub Doors (`runDoor`, `propagatingStub`)

These doors are RPC methods behind a binding, reached only through the host Worker. They are not the external doors that `defineDoor` (or the legacy `Hera.defineEntrypoint`) describes. A Durable Object is reached from outside only through the Worker that holds its namespace binding, so declare the external door for that Worker: `defineDoor` in new code ([guide](v1-boundaries.md#4-inbound-doors-definedoor-doorrouter-queuedoor)), or the legacy `Hera.defineEntrypoint` where it is already used ([guide](workers-and-routes.md#declaring-a-door-heradefineentrypoint)). The object class itself declares none.

A door is a public method a Worker calls through a plain Workers RPC stub that answers a raw value,
not a `HeraRpcResult` envelope (`Hera.rpcMethod` covers the envelope case). `this.runDoor(name,
callArgs, body)` runs one call as an invocation of the object's `telemetry()` (the same hook alarm
passes use), parented under the caller's `traceparent` when the call's last argument is Hera's
marked invoke meta, a fresh root otherwise. The promise settles with the body's own value or
rejection. `this.runDoorSync` is the synchronous form; the free functions `runDoor(hook, …)` /
`runDoorSync(hook, …)` take a `HeraTelemetryHook` (or `undefined`) for a class that is not a Hera base.

`body` receives `within`. Every effect the body runs on a fresh runtime, `runWithTenantCtx`
included, goes through it, so its spans and log lines join the door's invocation instead of falling
back to the console:

```ts
import * as Effect from "effect/Effect"
import { createHeraLogger, Hera } from "@sibylline-labs/hera"
import { givenOptional } from "@sibylline-labs/hera/rpc"
import { HeraTelemetry } from "@sibylline-labs/hera/telemetry"

declare const isolateTelemetry: ReturnType<typeof HeraTelemetry.make>
const logger = createHeraLogger({ service: "ledger" })

export class LedgerDO extends Hera.TenantDurableObject.configure({ service: "ledger" }) {
  protected override telemetry() {
    return isolateTelemetry
  }

  /** A door: the trailing `callArgs` hold the caller's marked meta, when it sent one. */
  rows(limit?: number, ...callArgs: ReadonlyArray<unknown>): Promise<number> {
    const max = givenOptional(limit) ?? 50
    return this.runDoor("ledger.rows", [limit, ...callArgs], (within) =>
      this.runWithTenantCtx(within(logger.info("ledger.rows").pipe(Effect.as(max))))
    )
  }
}
```

The caller wraps its stub with `propagatingStub(stub, traceparent)` (`@sibylline-labs/hera/rpc`),
which appends `{ __heraRpcMeta: true, traceparent }` after the arguments of every method call and
leaves `fetch`, `connect`, `then` and symbol-keyed members alone; with no `traceparent` it answers
the stub itself. Its type, `HeraFilledStub<T>`, makes every optional parameter a required
`X | undefined`, so a caller cannot leave the slot the meta would fall into: write
`stub.rows(undefined)`, not `stub.rows()`. A door still reads each optional through
`givenOptional`, for callers that do not use the wrapper.

### Doors that never create storage

The first `transactSync` on an object creates every table (§2), so a door anyone can call with a forged
id, or one that is called after a purge, would create storage for nobody. Pass `runDoor` or
`runDoorSync` a last argument that says what the door does to storage:

- `{ uninitialized: () => value }` marks a non-creating door. On an object with no storage, or a purged
  one, the door answers `value` and its body never runs. The answer's type joins the door's return type,
  and for `runDoor` the function may be async.
- `{ creates: true }` marks a door that may create storage.

With neither, a door behaves as it always has. To make a forgotten mark safe, set
`storageCreation: "creating-doors"` on the class: a first write is then refused with `HeraSqlError`
(`operation: "initialize"`) and creates nothing unless a door marked `{ creates: true }` is running.
That covers every write path: `db.transactSync`, `db.exec`, jobs and the domain alarm.

```ts
import * as Effect from "effect/Effect"
import { Hera } from "@sibylline-labs/hera"

type Usage = { readonly ok: true; readonly grants: number } | { readonly ok: false; readonly code: "not_found" }

export class GrantDO extends Hera.TenantDurableObject.configure({
  service: "grants",
  storageCreation: "creating-doors",
  migrations: [{ version: 1, name: "001_grants", sql: "CREATE TABLE grants (id TEXT PRIMARY KEY)" }],
}) {
  /** The one door that may create this object's storage. */
  provision(id: string, ...callArgs: ReadonlyArray<unknown>): Promise<void> {
    return this.runDoor("grants.provision", callArgs, (within) =>
      this.runWithTenantCtx(
        within(this.db.transactSync((tx) => tx.exec("INSERT INTO grants (id) VALUES (?)", [id]))).pipe(Effect.asVoid)
      ), { creates: true })
  }

  usage(...callArgs: ReadonlyArray<unknown>): Promise<Usage> {
    return this.runDoor("grants.usage", callArgs, (within) =>
      this.runWithTenantCtx(
        within(this.db.transactSync((tx) => tx.query("SELECT id FROM grants"))).pipe(
          Effect.map((rows) => ({ ok: true as const, grants: rows.length }))
        )
      ), { uninitialized: () => ({ ok: false, code: "not_found" }) })
  }
}
```

- **The check runs once, on entry.** A purge that lands while the body awaits is still safe: `this.db`
  refuses every statement from then on.
- **The creating mark covers the object, not one call.** While a creating door is in flight, another
  door's first write goes through.
- **Existing storage is unaffected.** Once an object is initialised, no door is refused, marked or not,
  and a wake still applies new migrations.
- The free functions `runDoor(hook, …)` and `runDoorSync(hook, …)` take no such argument: they know no
  storage.

## 11. SQL Cost and `hera.sql_hot_query`

Every statement `this.db` runs (`exec` and `query`, on the client or a transaction's `tx`) is metered on
its cursor's `rowsRead` and `rowsWritten`, read after the cursor is drained. A `transactSync` /
`transactWithOutbox` call totals its statements, nested transactions included, and is sampled once when
it ends, committed or rolled back. A statement or transaction at or over either threshold writes one
`warn` line, `hera.sql_hot_query`, whose fields are exactly:

| Field | Value |
|---|---|
| `op` | `exec`, `query`, `transactSync` or `transactWithOutbox` |
| `rows_read` / `rows_written` | the cursor's counts, or the transaction's totals |
| `sql_shape` | `normalizeSqlShape(sql)`: every string, blob, double-quoted and numeric literal replaced by `?`, comments dropped, whitespace collapsed, cut to `SQL_SHAPE_MAX` (512) characters; a transaction carries its heaviest statement's shape |

Bound parameters never reach the meter, and the line carries no SQL text other than the shape. Work under
both thresholds writes nothing, so a healthy object adds no log volume. Hera's own bookkeeping SQL
(migrations, outbox, jobs, operations, the alarm slot) is not metered.

A `Hera.agent` object also meters the statements the agent plane runs itself: the model-request meter, the
run-model pins and the trace lookup behind `runTraceCarrier`. Each is sampled with `op: "exec"`. A subclass
gets the same path as the protected `this.meteredSql.exec(sql, ...bindings)`: `ctx.storage.sql` with a sample
per statement, and unlike `this.db` it never initialises Hera's storage. SQL that Pi, Lifecycle or your own code
runs on `ctx.storage.sql` is not metered.

The code defaults are `HERA_SQL_COST_DEFAULTS` (`rowsRead: 250`, `rowsWritten: 50`). The `sqlCost`
option overrides them per field and can observe every sample. `thresholds` may be a value, a dial (below) or
a getter, read on every sample, so it can follow a reading the object already holds; a getter that throws, or a field that is
not a non-negative number, falls back to the default for that field.

```ts
import { Hera, type HeraSqlCostThresholds } from "@sibylline-labs/hera"

declare const currentDials: () => HeraSqlCostThresholds

export class LedgerDO extends Hera.TenantDurableObject.configure({
  service: "ledger",
  sqlCost: { thresholds: () => currentDials() },
}) {}
```

### Thresholds from a Logfire dial

`HeraSqlCostDial.make({ variables })` follows a Logfire managed variable, so the thresholds change without a
deploy. `variables` builds the object's dial reader from its env; hold the readers and the dial at module
scope, so an isolate shares one reading.

```ts
import { Hera, HeraConfig, HeraSqlCostDial } from "@sibylline-labs/hera"

interface Env {
  readonly LOGFIRE_READ_TOKEN?: string
  readonly LOGFIRE_BASE_URL?: string
}

const readers = HeraConfig.dialReaders()
const sqlThresholds = HeraSqlCostDial.make({
  variables: (env: Env) => readers.reader({ token: env.LOGFIRE_READ_TOKEN, base: env.LOGFIRE_BASE_URL }),
})

export class LedgerDO extends Hera.TenantDurableObject.configure<Env>({
  service: "ledger",
  sqlCost: { thresholds: sqlThresholds },
}) {}
```

The variable is `hera_sql_cost_thresholds` (`HERA_SQL_COST_VARIABLE`; `name` picks another), a JSON object
`{ "rowsRead"?: n, "rowsWritten"?: n }` of positive integers. A key it leaves out keeps its default, and an
unset, unreadable or refused variable keeps 250 / 50.

A statement never waits for Logfire: it reads the held numbers from memory, and when they are older than
`refreshMs` (default 60 s) it schedules one read that starts after the statement returns. So:

- An isolate's first statements are judged at 250 / 50, until its first read answers.
- A change applies within `refreshMs` plus the reader's `ttlMs`, about two minutes by default, and only
  while statements run.

`observe` receives a `HeraSqlCostSample` (`{ kind: "statement" | "frame", op, rowsRead, rowsWritten,
sqlShape, hot }`) for every statement and transaction. `HeraTest.sqlCost()` (Testing guide §3) wraps it
for budget assertions.

## 12. Durable Operations (`tx.enqueueOperation`, `static operations`)

Some work is a line of external calls that must all happen: delete an org's rows, then its objects, then its billing customer. An operation runs such a chain on the composite alarm until it completes or fails for good, and keeps its result. For a lifecycle whose edges matter, use a state machine (§9). For timed work with no payload or result, use a job (§7).

Declare each kind under `static operations` with `HeraOperation.define`, and register one by id inside a transaction:

```ts
import { Hera } from "@sibylline-labs/hera";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HeraOperation, type HeraOperations, TenantDurableObject } from "@sibylline-labs/hera/durable-object";

interface Env {
  readonly BILLING: { cancel(org: string, idempotencyKey: string): Promise<string> };
  readonly FILES: { removeAll(org: string): Promise<void> };
}

export class OrgDO extends TenantDurableObject.configure<Env>({
  service: "org-do",
  migrations: [{ version: 1, name: "001_orgs", sql: "CREATE TABLE orgs (id TEXT PRIMARY KEY, state TEXT NOT NULL)" }],
}) {
  static readonly operations = {
    deleteOrg: HeraOperation.define({
      payload: Schema.Struct({ org: Schema.String }),
      result: Schema.Struct({ receipt: Schema.String }),
      attemptTimeoutMs: 30_000,
      run: ({ org }, ctx, self: OrgDO) =>
        Hera.fn("Org.delete")(function* () {
          const receipt = yield* ctx.memoize(
            "cancel-billing",
            Schema.String,
            Effect.tryPromise(() => self.env.BILLING.cancel(org, `${ctx.id}:cancel-billing`)),
          );
          yield* ctx.memoize("remove-files", Schema.Void, Effect.tryPromise(() => self.env.FILES.removeAll(org)));
          return { receipt };
        })(),
    }),
  };
  declare readonly operations: HeraOperations<typeof OrgDO.operations>;

  requestDeletion(requestId: string): Promise<void> {
    const org = this.orgId;
    return this.runWithTenantCtx(
      this.db.transactWithOutbox(function* (tx) {
        yield* tx.exec("UPDATE orgs SET state = 'deleting' WHERE id = ?", [org]);
        yield* tx.enqueueOperation({ id: requestId, op: "deleteOrg", payload: { org } });
      }).pipe(Effect.asVoid),
    );
  }

  deletion(requestId: string) {
    return this.operations.getOperationResult("deleteOrg", requestId);
  }
}
```

- **The id is an idempotency key.** `(channel, id)` names one operation; `channel` defaults to `default`. Registering it again with the same `op` and payload, in any key order, runs nothing and answers the stored operation with `created: false`, whether it is pending, completed or failed. Another `op` or payload fails with `HeraOperationConflictError` (`idempotency_conflict`, 409). An unregistered `op`, or a payload its schema refuses, fails with `HeraOperationError`.
- **Steps run once.** `ctx.memoize(stepKey, schema, effect)` stores the value of a finished step, and a later attempt answers it without running the effect. Give each step its own key. The value is written after the effect ran, so an attempt cut off in between runs that step again: pass the external call an idempotency key, as above. Stored steps are deleted when the operation settles, except that one a deploy may still renew (below) keeps them.
- **An attempt has a lease and a timeout.** It is counted before the handler runs. After `attemptTimeoutMs` (default 60 seconds, at most 14 minutes) it fails, an `Effect` handler is interrupted and `ctx.signal` aborts. A promise is not stopped by that, so pass the signal to `fetch`. An attempt lost with its instance comes back when its lease ends.
- **A late attempt changes nothing.** Every write carries the operation's generation and attempt. An attempt that finishes after a newer one started, after its budget was renewed, or after its id was purged and used again, stores no result and no step, and its next `memoize` fails before running the effect. An attempt that timed out is late at once, while the operation still waits out its backoff: a step that finishes then fails its caller and is run again by the next attempt.
- **Failures.** A failed attempt is retried on `backoff` (1 second doubling to 300 seconds), counted from when it failed, and logs `hera.operations.retrying` at warn. After `maxAttempts` (default 20) the operation settles `failed` and logs `hera.operations.failed` at error: alert on it. To give up sooner, fail with `new HeraOperationFatalError({ reason })`, or answer `false` from `isRetryable(error)`. A result or step value that its own schema refuses also fails for good, because the work behind it has already run.
- **A deploy can renew a spent budget.** Give the object the version of its code, `deployVersion: env.CF_VERSION_METADATA?.id` with a version metadata binding, and an operation that failed only because `maxAttempts` ran out is tried again when that version changes. It gets a full budget and a new `ctx.generation`, keeps its finished steps, and logs `hera.operations.renewed` at warn. This happens on the object's next wake, or at once when the budget began under an earlier version. A restart under the same version renews nothing, so a crash loop stays bounded. A fatal or non-retryable failure is never renewed, and neither is one that ran out while no `deployVersion` was set. An operation still pending when you first set `deployVersion` counts as begun under an earlier version, so it gets one more budget. An object nothing calls does not wake for a deploy.
- **A large payload is stored apart.** Below 2 KiB the canonical JSON (RFC 8785) sits in the operation's row. From 2 KiB the row holds its SHA-256 digest, and the bytes go in chunks of up to 1 MiB, so a payload may exceed SQLite's 2 MB limit on one value. A repeated id is then compared by digest. The digest is checked before each run, and a mismatch fails the operation without calling the handler. The chunks are deleted with the row and never before it.
- **What is stored and logged.** The payload, result and step values are stored as JSON and never logged. A failure's reason is redacted, then stored and logged. The channel and id are logged, so keep secrets out of them.
- **Results.** `this.operations.getOperationResult(op, id, channel?)` answers `{ status: "not_found" }`, `{ status: "pending", attempt, nextAttemptAt, lastError }`, `{ status: "completed", result }` or `{ status: "failed", error, cancelled?, drainUntil? }`. An id held by another `op` is `not_found`. The `declare` line above types the names and results.
- **Cancellation and monotonic draining.** `this.operations.cancelOperation(id, channel?)` is a `SyncEffect` that settles a pending operation as failed (`cancelled: true`), deletes its memos, aborts any live attempt's `ctx.signal`, and preserves any in-flight attempt lease in a strictly monotonic `drainUntil` floor (also raised whenever an attempt times out and never lowered by a later attempt). `this.operations.getDrainStatus(op, id, channel?)` answers `{ drained: true }` once the operation is no longer pending and the clock is past `drainUntil`, or `{ drained: false, waitUntilMs }` while an abandoned remote call may still land.
- **Retention.** A completed operation whose definition sets `retentionMs` deletes itself on the alarm once that long has passed since it completed or was last enqueued again, whichever is later. After that the same id runs anew, so set it longer than any caller keeps retrying. The window is written when the operation completes or is enqueued again, so adding, changing or removing `retentionMs` does not touch the rows already completed until then: purge an old backlog. Failed operations, and completed ones without `retentionMs`, stay until you purge them. `this.operations.purgeOperationsBefore(cutoffMs, channel?)` deletes one channel's operations that settled before the cutoff and answers how many; without a channel it purges `default`. A pending operation is never purged. Run it from a cron job (§7). A purged id can be registered again, which is also how a failed operation is run afresh.
- **Order.** A pass runs operations last, longest due first, `alarmJobConcurrency` at a time and at most `outboxBatchSize` a pass.
- **Use it inside `transactWithOutbox`,** which arms the alarm for it. An operation registered in a plain `transactSync` waits for the next arm or wake.

An operation whose handler is missing (a rollback to an older build) is retried like any failure, so rolling forward completes it. An object that existed before this feature gains the tables on its next wake. A build from before payloads were split cannot read one of 2 KiB or more: its attempts fail without calling the handler until it settles `failed`, and rolling forward does not renew it. After such a rollback, purge those ids and register them again.

```ts
import * as Schema from "effect/Schema";
import { HeraOperation, TenantDurableObject } from "@sibylline-labs/hera/durable-object";

interface Env {
  readonly CF_VERSION_METADATA?: { readonly id?: string };
}

export class ImportDO extends TenantDurableObject<Env> {
  static readonly operations = {
    importRows: HeraOperation.define({
      payload: Schema.Array(Schema.String),
      result: Schema.Number,
      retentionMs: 7 * 86_400_000,
      run: (rows) => rows.length,
    }),
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, { service: "import-do", deployVersion: env.CF_VERSION_METADATA?.id });
  }
}
```

## 13. Cached Values That Outlive the Isolate (`HeraDurableCache`)

A [`HeraCache`](caching.md) in a Durable Object is lost on every eviction, so an upstream outage reaches an object that woke during it. `HeraDurableCache.tiered` is the same cache with its successes also kept in the object's SQLite:

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HeraDurableCache, TenantDurableObject } from "@sibylline-labs/hera/durable-object";

const Settings = Schema.Struct({ theme: Schema.String, updatedAt: Schema.Date });

interface Env {
  readonly SETTINGS: { read(orgId: string): Promise<typeof Settings.Type> };
}

export class OrgDO extends TenantDurableObject.configure<Env>({ service: "org-do" }) {
  private readonly settings = HeraDurableCache.tiered({
    db: this.db,
    namespace: "settings",
    schema: Settings,
    ttlMs: 60_000,
    staleIfErrorMs: 24 * 60 * 60_000, // a day of outage, evictions included
    onStaleServe: ({ ageMs, reason }) => this.logger.warn("settings.stale", { ageMs, reason }),
    lookup: (orgId: string) =>
      Effect.tryPromise({ try: () => this.env.SETTINGS.read(orgId), catch: () => "unavailable" as const }),
  });

  theme(): Promise<string> {
    return this.runWithTenantCtx(Effect.map(this.settings.get(this.orgId), (settings) => settings.theme));
  }
}
```

It takes every `HeraCache.make` option but `store`, and returns the same `{ get, invalidate, clear }`. For `staleMs`, pass `scheduleRefresh: (task) => this.ctx.waitUntil(this.runWithTenantCtx(task))`. As with any stale window, **do not use one for a check that grants access** ([why](caching.md#serving-stale-answers)).

- **Lazy.** `_hera_cache` is created by the first write, not by a migration. Building the cache and reading it write nothing, so an untouched object stays empty.
- **Purge-safe.** Writes go through `this.db`. After `purgeStorage()` a lookup that settles late still answers its caller, and its write is refused.
- **Ages carry over.** A new instance reads a row with the time its lookup settled, so an eviction neither renews a value nor costs a lookup.
- **Schema.** Values are stored as JSON through `Schema.toCodecJson`, so a `Date`, an `Option` or a `bigint` comes back as itself. A row the schema refuses, say after a deploy that changed its shape, is a miss.
- **Size.** Rows live for the longest window. `durableMaxEntries` (default 200) caps the rows of a `namespace`: a write drops the expired ones, then those that expire soonest. A read records no use, since that would be a write. Build one cache per namespace. Each write is one transaction, so several instances and fibers over one namespace hold the same cap. A write that adds a key counts the namespace, one row read per key, so a cap of 250 or more can log `hera.sql_hot_query` (§11) on each of them; a write to a key already stored counts nothing. A lowered cap takes effect at the next new key.
- **When storage fails.** A failed read or write logs [`hera.cache.store_failed`](../ERRORS.md) at warn, and the lookup's answer still reaches the caller. A failed `invalidate` or `clear` dies: a row left behind would come back after the next eviction.

`HeraDurableCache.make({ db, namespace, schema, ttlMs, maxEntries? })` is the storage tier alone: `get(key)` answers `Option<{ value, storedAt }>`, and `set(key, value, storedAt?)`, `delete(key)` and `clear()` fail with `HeraSqlError`. `set` refuses a `storedAt` that is not a finite number, and one that fails stores nothing. Call it outside `transactSync`.

## 14. Hibernating WebSockets (`HeraDurableSocket`)

`HeraDurableSocket.make` holds the WebSockets of one object through [hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/): the object is evicted while its clients stay connected, and is built again for the next frame. The helper owns the accept, the state a socket carries across that gap, what a client may send, and what happens when a socket dies.

**It does not decide who may connect.** Authenticate and authorize the request before `accept`, in your Worker or in `fetch`, and write into the attachment who was admitted. An open socket outlives the check that admitted it, so also close it when that access ends: tag it, and call `closeTagged` on a revoke.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HeraDurableSocket, TenantDurableObject } from "@sibylline-labs/hera/durable-object";

const Typing = Schema.Struct({ type: Schema.Literal("typing"), on: Schema.Boolean });

export class RoomDO extends TenantDurableObject.configure({ service: "room" }) {
  private readonly live = HeraDurableSocket.make({
    ctx: this.ctx,
    attachment: Schema.Struct({ memberId: Schema.String, joinedAt: Schema.Date }),
    autoResponse: { request: "ping", response: "pong" },
    replay: { db: this.db, maxEvents: 500 },
    inbound: {
      typing: {
        schema: Typing,
        handle: ({ on }, { ws, attachment }, live) =>
          live.broadcast({ type: "typing", on, memberId: attachment.memberId }, (_, other) => other !== ws),
      },
    },
  });

  override async fetch(request: Request): Promise<Response> {
    // Set by the Worker once it has authenticated the caller; this object is reachable only through it.
    const memberId = request.headers.get("x-member-id");
    if (memberId === null) return new Response(null, { status: 403 });
    const cursor = new URL(request.url).searchParams.get("cursor");
    const { 0: client, 1: server } = new WebSocketPair();
    await this.runWithTenantCtx(
      this.live.accept(server, {
        attachment: { memberId, joinedAt: new Date() },
        tags: [`member:${memberId}`],
        resumeFrom: cursor === null ? undefined : Number(cursor),
      }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return this.runDoor("room.message", [], (within) => this.runWithTenantCtx(within(this.live.onMessage(ws, data))));
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const { orphanedTags } = await this.runWithTenantCtx(this.live.onClose(ws, code));
    for (const tag of orphanedTags) this.logger.info("room.left", { tag });
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.runWithTenantCtx(this.live.onError(ws, error));
  }

  post(text: string): Promise<{ readonly seq: number }> {
    return this.runWithTenantCtx(this.live.publish({ text }));
  }

  removeMember(memberId: string): Promise<number> {
    return this.runWithTenantCtx(this.live.closeTagged(`member:${memberId}`, 1008, "removed"));
  }

  protected override beforePurge() {
    return this.live.closeAll();
  }
}
```

Make one helper per object. The platform lists every socket the object holds, so a second helper with another attachment would close the first one's. For several kinds of socket, make the attachment a union.

- **Attachment.** Stored through `Schema.toCodecJson`, up to the platform's 16 KiB, and decoded on every read. A socket whose attachment does not decode, say after a deploy that changed its shape, is closed `1011` wherever the helper meets it and logs `hera.socket.attachment_unreadable`. `writeAttachment` replaces it.
- **Inbound frames.** A client may send only the kinds in `inbound`, named by the `type` key (`discriminator` renames it). The schema covers the whole frame, and a key it does not declare refuses it. A frame over `maxFrameBytes` (default 64 KiB) closes the socket `1009`, and a binary one `1003`. Anything else refused is answered `{ type: "error", code: "bad_frame", reason }`, where `reason` is `not_json`, `unlisted` or `malformed`, or closed `1008` with `refusal: "close"`. What the client sent is never repeated in the answer or in the `hera.socket.frame_refused` log line. Nothing limits how often a client sends; use [`HeraRateLimit`](rate-limiting.md) for that.
- **Handlers.** A handler that fails or throws closes its socket `1011` and logs `hera.socket.handler_failed`. Frames are handled concurrently while a handler waits on I/O. Its third argument sends and broadcasts. To reach `this.live` itself, for `publish` say, call a method with a declared return type; TypeScript cannot infer `live` from a handler that names it.
- **Sends.** `send` answers whether the socket was open. `broadcast(frame, filter?)` carries on past a dead socket, closes it and counts it in `dropped`.
- **Replacing a socket.** `accept({ replaceTag })` accepts the new socket, then closes those already under that tag (`1000 "replaced"`, or `replaceCloseCode` and `replaceCloseReason`). If the accept is refused, the old socket stays.
- **Closing.** The platform still lists a closing socket under its tags, so do not count `getWebSockets(tag)` in a close handler. Release state only for the `orphanedTags` that `onClose` and `onError` answer: the tags no other open socket carries. A replaced socket's tag is not among them. A frame that arrives after the object closed its socket is ignored.
- **Ping.** With `autoResponse` the platform answers an exact `request` text itself, and the object stays asleep. Browsers cannot send protocol pings, so this is their heartbeat.
- **A throw in your own `fetch` or `webSocket*` method.** The base class answers it: `fetch` with a 503, a socket handler by closing the socket `1011`. It logs `hera.entry.defect` ([entry guard](telemetry.md#durable-object-entries-and-heraentry)).
- **Storage.** Nothing is written by building the helper, accepting a socket or reading, and no alarm is armed. Only `publish` writes.

### Replay after a reconnect

With `replay`, `publish(event)` stores the event in `_hera_socket_events` under the next `seq`, sends `{ type: "event", seq, event }` to every open socket, and keeps the newest `maxEvents`. A client remembers the last `seq` it saw and sends it back when it reconnects; `accept({ resumeFrom })` sends what came after, in order and before anything new.

When the buffer no longer holds everything after that cursor, the client gets `{ type: "resync", floor, head }` and no events. It must load its state afresh and carry on from `head`. A cursor past `head`, or one that is not a whole number, gets the same. `accept` and `replay` answer which it was.

- **Every socket may see every event.** A stored event is replayed to whoever asks, so publish only what all of the object's clients may read. For a narrower audience use `broadcast` with a filter, which is not stored.
- **`replay(ws, cursor)`** does the same on an open socket. Events the client already received are sent again, so it should drop a `seq` it has seen.
- **A purge starts again at 1.** A client that kept a cursor from before it is told to resync only while its cursor is past the new `head`.
- **Cost.** A resume reads one row per event it sends, so one of 250 events or more can log `hera.sql_hot_query` (§11).

## 15. Commutative Revocation Tombstones (`HeraRevocationLedger`)

When a caller picks an id before provisioning a grant or route, a `revoke(id)` can arrive before `provision(id)` — including on a cold object whose tables do not exist yet. `HeraRevocationLedger` keeps credential-free tombstones in `_hera_revocations` inside the caller's `SyncTx` transaction, with strictly monotonic retention and automatic composite-alarm expiry:

```ts
import * as Effect from "effect/Effect";
import { HeraRevocationLedger, TenantDurableObject } from "@sibylline-labs/hera/durable-object";

export class GrantDO extends TenantDurableObject.configure({
  service: "grant-do",
  storageCreation: "creating-doors",
}) {
  provision(id: string): Promise<"active" | "revoked"> {
    const now = this.now();
    return this.runDoor(
      "grants.provision",
      [],
      (within) =>
        this.runWithTenantCtx(
          within(
            this.db.transactSync(function* (tx) {
              if (yield* HeraRevocationLedger.isRevoked(tx, "grants", id, now)) return "revoked" as const;
              return "active" as const;
            }),
          ),
        ),
      { creates: true },
    );
  }

  revoke(id: string): Promise<void> {
    const now = this.now();
    return this.runDoor(
      "grants.revoke",
      [],
      (within) =>
        this.runWithTenantCtx(
          within(
            this.db
              .transactWithOutbox(function* (tx) {
                yield* HeraRevocationLedger.record(tx, "grants", id, { nowMs: now, retentionMs: 86_400_000 });
              })
              .pipe(Effect.asVoid),
          ),
        ),
      { creates: true },
    );
  }
}
```

- **Monotonic retention.** Repeating `record` never shortens an existing `expiresAt`, and omitting `retentionMs` (or passing `null`) keeps the tombstone until explicit deletion or `purgeStorage()`.
- **Creating-door revokes.** Mark authenticated internal `revoke` doors `{ creates: true }` alongside `provision`, while keeping public `authorize` doors `{ uninitialized: () => ... }` so unauthenticated reads never initialise storage.
- **Alarm pruning.** Calling `record` inside `transactWithOutbox` arms the composite alarm for the earliest finite expiry, and the alarm prunes expired rows automatically; `prune(tx, nowMs, namespace?)` and `nextExpiryAt(tx, afterMs?)` are available for domain alarms.

## 16. Monotonic Resource Fences (`HeraResourceFence`)

When a Durable Object provisions external compute or remote grants across open input gates, timing out an attempt does not cancel the remote RPC already on the wire. `HeraResourceFence` separates live attempt leases (`_hera_resource_fence_attempts`) from strictly monotonic abandoned-attempt drain windows (`_hera_resource_fences.abandoned_until`), so a later attempt finishing cleanly never clears an earlier timed-out attempt's hold:

```ts
import { HeraResourceFence, TenantDurableObject } from "@sibylline-labs/hera/durable-object";

export class RunDO extends TenantDurableObject.configure({ service: "run-do" }) {
  canPurge(): Promise<boolean> {
    const now = this.now();
    return this.runWithTenantCtx(
      this.db.transactSync(function* (tx) {
        yield* HeraResourceFence.closeAll(tx, now);
        return (yield* HeraResourceFence.drainStatusAll(tx, now)).drained;
      }),
    );
  }
}
```

- **`acquire(tx, fenceKey, { attemptId, leaseMs, nowMs, singleFlight? })`** claims a live attempt lease (refusing if `fenceKey` is closed, or `"busy"` when `singleFlight: true` and another attempt is live).
- **`renew(tx, fenceKey, attemptId, { leaseMs, nowMs })`** / **`isHeld(...)`** re-checks before every subsequent external hop that the fence is still open and the attempt lease has not lapsed.
- **`finish(tx, fenceKey, attemptId)`** releases only that attempt's row and never shrinks `abandoned_until`.
- **`abandon(tx, fenceKey, attemptId, { fenceUntil, nowMs })`** releases the attempt and raises `abandoned_until` monotonically to `max(abandoned_until, fenceUntil, attempt.leaseUntil)`.
- **`close` / `closeAll`** irreversibly closes fence keys, and **`drainStatus` / `drainStatusAll`** reports `{ drained: true }` only once every live lease and abandoned drain window has elapsed.
