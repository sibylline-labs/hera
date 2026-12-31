# Architecture & Plane Isolation

`@sibylline-labs/hera` is the shared Effect v4 LTS runtime spine across both Cloudflare Worker services and standalone developer/CI CLIs (eris is one). Because one SDK serves both edge V8 isolates (`cloudflare:workers`) and standalone compiled CLI binaries (`bun build --compile`), strict plane isolation is the primary architectural invariant of the repository. Product wire contracts (versioned cross-service schemas) are not a plane: they live in their own package, which takes Hera as a peer dependency.

---

## The Four Planes

```mermaid
flowchart TD
    subgraph Entrypoints["Public Package Entrypoints"]
        Root["@sibylline-labs/hera (src/index.ts)"]
        CliEntry["@sibylline-labs/hera/cli (src/cli/index.ts)"]
        TuiEntry["@sibylline-labs/hera/tui (src/cli/tui/index.ts)"]
        TestEntry["@sibylline-labs/hera/testing (src/testing/index.ts)"]
    end

    subgraph Planes["Internal Source Planes (src/)"]
        Server["src/server/** (Routes, RPC, Queues, Worker Guard, TenantDurableObject, SyncTx, Agent)"]
        Cli["src/cli/** (HeraCli.verb, HeraCli.program, ErisError, Runner, AtomicPairWriter, writeFileAtomic, swapDirAtomic, DirLock)"]
        Core["src/core/** (HeraSchema, HeraConfig, HeraError, HeraLogger, HeraCtx, Hera.fn, HeraHttp, HeraTelemetry, HeraFlags)"]
        Testing["src/testing/** (HeraTest, In-Memory SQLite DO, RPC Doubles, Agent Doubles, Test Clock)"]
    end

    Root --> Server
    Root --> Core
    CliEntry --> Cli
    CliEntry --> Core
    TuiEntry --> Tui["src/cli/tui/** (HeraTui: prompt, select, confirm over TuiIo)"]
    Cli --> Core
    Server --> Core
    TestEntry --> Testing
    Testing --> Server
    Testing --> Cli
    Testing --> Core
```

### Dependency Rules

1. **`src/core/`** depends only on `effect`, and Web Standard APIs (`fetch`, `Response`, `crypto.subtle`, `AbortController`). It never imports from `src/server/`, `src/cli/`, or `src/testing/`.
2. **`src/server/`** depends on `src/core/`. It never imports from `src/cli/` or `src/testing/`, guaranteeing zero Node-only builtin leakage (`node:child_process`, `node:fs`) into Cloudflare Worker bundles.
3. **`src/cli/`** depends on `src/core/` and Node/Bun runtime builtins (`node:child_process`, `node:fs`, `node:os`, `node:path`). It never imports from `src/server/` or `src/testing/`, so `bun build --compile` produces standalone CLI binaries with zero `cloudflare:workers` imports.
   - **`src/cli/manifest/`** imports only its own siblings (no `effect`, no `node:*`, no handler code), so `--help`, help-json, docs, and shell completion run without loading handlers or `effect`. [`rules/ast-grep/hera-cli-manifest-pure.yml`](../rules/ast-grep/hera-cli-manifest-pure.yml) enforces this.
   - **`src/cli/pool/`** and `src/core/config/positive-int.ts` reach no package and no `node:*`, so a CLI can import their subpaths at start-up. [`test/hygiene/testing-host-free-graph.test.ts`](../test/hygiene/testing-host-free-graph.test.ts) walks their import graphs.
   - **`src/cli/tui/`** imports only its own siblings (no `effect`, no `node:*`, no other plane) and nothing in `src/` imports it, so `@sibylline-labs/hera/cli` never loads it and public eris vendors it flat. [`rules/ast-grep/hera-tui-vendorable.yml`](../rules/ast-grep/hera-tui-vendorable.yml) and [`rules/ast-grep/hera-tui-lazy.yml`](../rules/ast-grep/hera-tui-lazy.yml) hold both halves, and [`test/tui-cold-start.test.ts`](../test/tui-cold-start.test.ts) measures them against the CLI's 50ms budget.
4. **`src/testing/`** provides test utilities across all planes and is imported only by `test/**` or downstream consumer test suites via `@sibylline-labs/hera/testing`.

These boundaries are continuously enforced by [`test/hygiene/repo-layout.test.ts`](../test/hygiene/repo-layout.test.ts) and [`test/cold-start.test.ts`](../test/cold-start.test.ts).

---

## Compile-Time Auth & Tenancy Progression

Hera splits ambient request context into distinct `Context.Service` tags (`src/core/context/`):

- **`HeraPublicCtx`**: `{ requestId, service, logger, now }` — provided by `Hera.publicRoute`.
- **`HeraAuthedCtx`**: `{ ...HeraPublicCtx, orgId, actorId, actorKind, scopes, productCtx }` — a caller and organisation without stored-data access. No route helper provides it, and `Hera.authedRoute` refuses a handler that requires it at compile time ([guide](guides/workers-and-routes.md#which-context-a-handler-gets)).
- **`HeraTenantCtx`**: `{ orgId, requestId, actorId, actorKind, scopes, service, db, logger, scheduleDomainAlarm, now }` — provided by `Hera.authedRoute` / `Hera.tenantRoute` and `TenantDurableObject.runWithTenantCtx`.

Because `Hera.publicRoute` only provides `HeraPublicRouteEnv` (`HeraPublicCtx | HeraCtx | HeraLoggerService`), passing a `Hera.fn` that yields `HeraAuthedCtx` or `HeraTenantCtx` into `Hera.publicRoute` fails at TypeScript compile time. `Hera.authedRoute` likewise refuses `HeraAuthedCtx`.

---

## Request & Invocation Lifecycle

```mermaid
sequenceDiagram
    participant Caller as Caller (HTTP / RPC / CLI)
    participant Boundary as Boundary Runner (Route / DO / CLI)
    participant Ctx as HeraCtx / HeraTenantCtx / HeraCliCtx
    participant Fn as Hera.fn("Service.op")
    participant Outbound as HeraHttp / rpcClient

    Caller->>Boundary: Incoming Request, DO Call, or CLI argv
    Boundary->>Ctx: Decode headers/args & build scoped Context Layer
    Boundary->>Fn: Execute Effect with scoped Context & HeraLogger
    Fn->>Ctx: Yield context & enrich tracing span attributes
    Fn->>Outbound: Outbound HTTP / RPC call
    Outbound-->>Fn: Validated response or typed HeraError
    Fn-->>Boundary: Return value or yield HeraError / ErisError
    Boundary-->>Caller: JSON Response / problem+json error / CLI Exit Code
```

### Why Boundary-Only `Effect.run*`?

Running an Effect via `Effect.runPromise` or `Effect.runSync` inside domain logic drops ambient context layers (`HeraTenantCtx`, `HeraLoggerService`), breaks span hierarchy and fiber cancellation, and bypasses boundary error sanitization.

[`rules/ast-grep/hera-no-raw-effect-run.yml`](../rules/ast-grep/hera-no-raw-effect-run.yml) bans raw `Effect.run*` calls (the `With` forms, explicit type arguments, point-free references, renamed namespaces, named imports, computed access and destructuring included) everywhere except the framework boundary runners:
- `src/server/routes/` (HTTP route boundaries)
- `src/server/rpc/` (Worker RPC boundaries)
- `src/server/durable-object/` (Durable Object lifecycle & alarm boundaries)
- `src/server/worker/` and `src/core/telemetry/export.ts` (`waitUntil` Promise boundaries)
- `src/server/agent/tool/registration.ts` and `src/server/agent/host/` (agent runtime Promise boundaries)
- `src/cli/runtime/` (`HeraCli.verb` / `HeraCli.program` entry boundaries)
- `src/testing/runner/` (`HeraTest.runTest` boundary)
