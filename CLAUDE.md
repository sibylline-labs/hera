# CLAUDE.md — `@sibylline-labs/hera`

Agent and contributor instructions for `@sibylline-labs/hera`, the shared Effect v4 LTS runtime for Sibylline's TypeScript services, Workers, Durable Objects and CLIs.

## Architecture & Plane Isolation (`src/`)

`src/` is strictly partitioned into 4 top-level plane directories. **Never** place flat `.ts` monoliths directly in `src/` (only `src/index.ts` is permitted at the root of `src/`).

```
src/
├── index.ts                 # Root Worker/Server + Core barrel (NEVER exports cli or testing)
├── core/                    # Plane 1: Runtime-agnostic Effect v4 & Web Standard primitives
│   ├── schema/              # HeraSchema, brand/, decode/ (value-stripping), eris/ (srn), json-schema/
│   ├── config/              # HeraConfig 3-state env-reader, secret, hex-key, versioned keyring, whole-number env values, primitives
│   ├── errors/              # HeraError closed catalog, problem-details (RFC 7807 `application/problem+json`), converters, sanitizers
│   ├── logger/              # createHeraLogger, HeraLoggerService, redaction, serializer
│   ├── context/             # HeraPublicCtx, HeraAuthedCtx, HeraTenantCtx, HeraCtx, headers
│   ├── fn/                  # Hera.fn traced generator wrapper & span-enricher
│   ├── authority/           # HeraAuthorityVerifier port, HeraAuthorityRefusal, branded HeraAuthorityCtx<V> and HeraVerifiedOrg, the run-time-checked proof of an org (constructors never exported)
│   ├── flags/               # HeraFlags: per-org flags over Logfire OFREP (targetingKey + org_id), reader-owned TTL cache, ETag revalidation, code fallback
│   ├── cache/               # HeraCache: settled answers per isolate, TTL + negative TTL, stale windows (staleMs, staleIfErrorMs), LRU cap, optional store
│   ├── telemetry/           # HeraTelemetry: per-invocation Effect Tracer + Logger, 48/32 ring, tail promotion, OTLP/JSON via waitUntil, scrubExceptionStack + fingerprint
│   ├── object-store/        # HeraObjectStore: R2 over S3 (SigV4), etags, If-Match / If-None-Match, customMetadata
│   ├── jws/                 # HeraJws: compact ES256 JWS under a keyring's current version, public JWK set; rs256JwtSigner: RS256 JWTs from an RSA key PEM; HeraOidc: checks JWTs others signed, pinned rules, held key sets; WebCrypto only; es256.ts, rs256.ts and oidc.ts are the only doors to `effect/jose`
│   ├── crypto/              # HeraMac: sign a message as a URL-safe HMAC token and verify it in constant time; sha256Hex, constantTimeEqual: hash a token for storage and check a presented one (root and /core exports)
│   ├── openapi/             # HeraOpenApi.document: OpenAPI 3.1.0 from Effect schemas (deterministic, one components pool)
│   ├── hal/                 # HeraHal: HAL `_links` steering contract, LinksMode budgets (full/next/none), pure shapeHalResponse / shapeHalLinks, resolveNext (a chooser picks `next` from hydrated candidates, by key only)
│   ├── decision/            # Hera.decision: stateless Gemini Decisions API client, 1-20 typed questions, scrubbed input, one try, fails open
│   ├── v1/                  # @sibylline-labs/hera/v1/descriptors: zero-overhead SRNs (`srn:wire:`), brands, (d)=>d descriptors
│   └── http/                # HeraHttp whole-exchange timeout client, stream (live `Response`, header and idle deadlines apart), body-reader, retry-after, problem-response, graphql, reverse-forward (HeraHttp.forward: origin-pinned relay, header rules in forward-headers.ts), websocket (HeraWebSocket outbound sessions), oauth2/ (HeraOAuth2)
├── server/                  # Plane 2: Cloudflare Worker & Durable Object plane
│   ├── agent/               # @sibylline-labs/hera/agent: Hera.agent (Pi Durable host), Hera.agentTool (`recover`), capabilities (prompt slots, tool plans over an insert-only ledger), HeraAgentEgress (AI Gateway allowlist + meter), HeraModelTiers
│   ├── agent/models/        # @sibylline-labs/hera/agent/models: HeraModelTiers (flash / general / frontier over `agents_model_tiers`), model ids and HeraAgentModelDial, the per-agent model dial (tiers.ts, model-id.ts and dial.ts import no Pi package)
│   ├── agent/telemetry/     # @sibylline-labs/hera/agent/telemetry: HeraAgentTelemetry: Pi adapter, span records, scrub/GenAI-filter/export pipeline on core telemetry (subpath only, never in a barrel)
│   ├── workflow/            # @sibylline-labs/hera/workflow: Hera.workflow (WorkflowEntrypoint class from Effects), Hera.nonRetryable, 1 MiB and event-type guards; the only importer of `cloudflare:workflows`, so never in a barrel
│   ├── mcp/                 # @sibylline-labs/hera/mcp: HeraMcp.serve (sessionless MCP over Effect's request-scoped server, older handshakes answered without a session), HeraMcp.Call, HeraMcp.refusal; imports `effect/ai`, so never in a barrel
│   ├── ambient/             # @sibylline-labs/hera/ambient: HeraAmbient.burstWindow (dedup, bursts, lease-and-purge), HeraAmbient.permit (posture, budgets, proposals, backoff), HeraAmbient.params (closed 0-100 settings, prompt block, tool contracts), Ambient* pipeline types
│   ├── durable-object/      # TenantDurableObject, KeyedDurableObject, base-do, door-storage (non-creating doors, `storageCreation`), key-codec, jobs/, naming, migrations/runner, outbox/ (drainer, store, schema, state-*: the latest-state outbox), operations/ (keyed durable operations: store, attempt, memo, cancel, drain), revocation/ (HeraRevocationLedger: credential-free pre-provision revocation tombstones), fence/ (HeraResourceFence: live attempt leases + strictly monotonic abandoned-RPC drain windows), state-machine/ (HeraStateMachine: define, transition, insert, tombstone), cache/ (HeraDurableCache: the SQLite tier behind HeraCache), socket/ (HeraDurableSocket: hibernating WebSockets, attachment, inbound allowlist, replay log), run-due (the bounded due-row loop), sql/sync-tx
│   ├── service/             # Hera.createWorker: a Worker wired from its Pragma 2.0 `defineService` spec (exact doors with one handler or a map of methods, declared clients, `durableObjectClients` only an owned DO calls, owned tenant DOs); `dispatch` takes a HeraVerifiedOrg from Hera.verifiedOrg(verifier) or an authed route's ctx.verifiedOrg, never an OrgId
│   ├── worker/              # Hera.worker guard (fetch/queue/scheduled + waitUntil), Hera.entry and the Durable Object entry guard, HeraBoundaryDefect
│   ├── edge/                # @sibylline-labs/hera/edge: exactOriginCors (a caller's origin reflected only once a registry knows it, on every exit), originFreeEdgeCache (caches.default with nothing of the caller); subpath only
│   ├── oauth/               # @sibylline-labs/hera/oauth: ClientRegistry.configure (app lifecycle, contact codes, quotas, origin standing) and OAuthGrants.configure (PKCE codes, grants, rotating refresh tokens, `jti` replay), Durable Objects a consumer extends; subpath only
│   ├── routes/              # publicRoute, authedRoute, tenantRoute, headers, body, response, bffPassthrough (a portal's pass-through over a service binding: the reply unchanged, 503 when it fails)
│   ├── rpc/                 # rpcMethod, rpcClient, envelope
│   └── v1/                  # @sibylline-labs/hera/v1: HeraV1 runtime wrappers (verifier, doorRouter, queueDoor, bffClient, rpcBoundary, queueClient)
├── cli/                     # Plane 3: Runtime-neutral CLI plane (@sibylline-labs/hera/cli)
│   ├── errors/              # ErisError (exit codes 1/2/3/124), failure-block, scrubber
│   ├── manifest/            # @sibylline-labs/hera/cli/manifest: pure verb/group/plugin specs → routing, strict argv, help, eris-help/1, docs, bash/zsh completion (imports only siblings)
│   ├── pool/                # @sibylline-labs/hera/cli/pool: runPool (bounded pool over Promise workers) and the pool limits; reaches no package, for a CLI's start-up path
│   ├── runtime/             # HeraCli.verb (optional `authority` guard), HeraCli.program (runs a manifest), handler/hook, HeraCliCtx, bounded concurrency pool (forEachBounded)
│   ├── process/             # Runner subprocess supervisor, process tree snapshot & SIGTERM->SIGKILL escalation, detached and interactive (terminal hand-off) spawn modes
│   ├── fs/                  # writeFileAtomic, AtomicPairWriter (atomic env-file set), swapDirAtomic (whole directory) & PID-aware DirLock
│   ├── hal/                 # HeraCli.hal: --json `_links` shaping and typed next-action resolver (verb allowlist → argv, never shell text)
│   ├── tui/                 # @sibylline-labs/hera/tui: lazy guided steps (prompt/select/confirm), imports only siblings
│   └── hera-cli.ts          # HeraCli composite namespace
└── testing/                 # Plane 4: Test harness plane (@sibylline-labs/hera/testing)
    ├── fixtures/            # SAMPLE_IDS, makeTestHexKey, makeTestKeyring
    ├── context/             # makeTestLayer, makeTestCtx, makeTestTenantCtx, withTestEnv
    ├── runner/              # runTest, runTestExit, deterministic test clock (advanceClock, setClock), makeTestRunner (HeraTest.runner) fake process Runner
    ├── http-rpc/            # makeTestRouteRequest, makeTestRpcDouble, parseProblemDetailsResponse
    ├── authority/           # makeTestAuthority (HeraTest.authority) fake verifier, fails closed
    ├── flags/               # makeTestFlags (HeraTest.flags) in-memory flag reader on HeraFlags.fromSource
    ├── object-store/        # makeTestObjectStore (HeraTest.objectStore) in-memory object store
    ├── telemetry/           # makeTestTelemetry (HeraTest.telemetry): real HeraTelemetry over an in-memory OTLP host
    ├── dst/                 # @sibylline-labs/hera/testing/dst, and `@sibylline-labs/hera/dst` (same barrel, the browser-safe specifier for a deployed page): deterministic simulation (seeded interleavings, faults, shrinker); no node:*, cloudflare:* or effect imports; obligations/ answers dst-attestation@1 (private-field non-interference, custody and injection containment, value conservation, external-webhook lifecycle); twins/ simulates a card issuer, a money rail, a merchant and an entity tracker by seed
    ├── workers-stub/        # /testing/cloudflare-workers and /testing/cloudflare-workflows stubs & /testing/bun-preload (outside workerd)
    ├── agent/               # @sibylline-labs/hera/testing/agent: HeraAgentTest scripted model at the egress seam
    ├── durable-object/      # @sibylline-labs/hera/testing/durable-object: in-memory SQLite DO harness, hibernatable test sockets, DO-backed layer & HeraTest
    └── hera-test.ts         # HeraTest composite namespace
```

## Non-Negotiable Hygiene Rules

1. **File Size Cap (≤ 300 lines)**:
   - Every `.ts` file under `src/` is enforced at **≤ 300 lines** by `test/hygiene/repo-layout.test.ts` (target 60–250 lines).
   - Pure helpers (AST describers, issue formatters, header parsers, retry-after parsers, error sanitizers, SQLite adapters, lockfile helpers) must live in dedicated leaf modules, **never** nested inside large functions or class methods.
2. **Strict Plane Boundaries**:
   - `src/core/**` must **never** import from `src/server/**`, `src/cli/**`, or `src/testing/**`.
   - `src/server/**` must **never** import from `src/cli/**` or `src/testing/**` (nor Node-only modules like `node:child_process`, `node:fs`).
   - `src/cli/**` must **never** import from `src/server/**` or `src/testing/**` (nor `cloudflare:workers`).
   - `src/index.ts` must **never** re-export `src/cli/**` or `src/testing/**`.
3. **AST-Grep Guardrails (`rules/ast-grep/`)**:
   - `hera-no-raw-effect-run`: `Effect.runPromise` / `runSync` / `runFork` / `runCallback` / `runPromiseExit` / `runSyncExit` and the `With` form of each, under any name (renamed namespace, named import, computed access, destructuring), are forbidden outside the designated boundary files (`src/server/routes/`, `src/server/durable-object/`, `src/server/workflow/`, `src/cli/runtime/`, `src/testing/runner/`, plus `src/core/crypto/token-hash.ts` (`sha256Hex` answers a Promise by contract), `src/core/telemetry/export.ts` and `src/server/worker/`, the `waitUntil` Promise boundaries, and the agent plane's Promise boundaries `src/server/agent/tool/registration.ts` and `src/server/agent/host/`).
   - `hera-agent-tool-via-hera`: Pi tool registrations (`ToolRegistration`, `defineTool`, `defineExtension`, `createRegistry`, raw `parameters` + `execute` literals) are built only in `src/server/agent/`; elsewhere use `Hera.agentTool`.
   - `hera-agent-sql-metered`: `storage.sql` is forbidden in `src/server/agent/` (the `LifecycleAlarmDriver` argument aside); pass `this.meteredSql`, so the SQL cost meter samples the statement.
   - `hera-no-effect-v3`: Legacy Effect v3 APIs (`Context.GenericTag`, `Effect.Service`, `Data.TaggedError`, `Schema.struct`, `@effect/schema`) are forbidden.
   - `hera-single-fn-syntax`: Application code must use `Hera.fn("Service.op")(function* () { ... })` instead of raw `Effect.gen` or multi-step `Effect.flatMap` chains.
   - `hera-tui-vendorable` / `hera-tui-lazy`: `src/cli/tui/` imports only its own siblings (it is vendored into public eris), and nothing else in `src/` imports it (it stays out of the `hera/cli` cold start).
   - `hera-cli-manifest-pure`: `src/cli/manifest/` imports only its own siblings, so `--help` and completion load no handler and no `effect`.
   - `hera-no-global-fetch-mutation`: no assignment to `globalThis.fetch` / `global.fetch` / `window.fetch` / `self.fetch` (or `Object.assign` / `Object.defineProperty` onto the global) in production code; thread payload changes through `HeraCli.hookPoint` + `HeraCli.hook`.
   - `hera-alarm-via-driver`: `setAlarm` / `getAlarm` / `deleteAlarm` (any literal spelling) are forbidden in `src/` outside `src/server/durable-object/alarm-driver.ts` and `src/testing/`; every alarm arm, read and clear goes through the object's `AlarmDriver`.
   - `hera-no-span-private-events`: no read of a span's private `_events` field in `src/`; read `span.events` on a `Tracer.NativeSpan`.
   - `hera-no-isolate-state`: no module-scope `let` / `var` or empty `Map` / `Set` / `WeakMap` / `WeakSet` accumulator in `src/core/**`; hold state in the object a factory returns.
   - `hera-no-hand-rolled-ctx`: Do not construct manual `Layer.succeed(HeraCtx, ...)` mocks in tests; use `HeraTest.layer(...)`.
   - `hera-is-pattern-needs-u-flag`: `Schema.isPattern` regex literals need the `u` flag (flags must match `/^[dg]*uy?$/`), or effect drops the pattern from the exported JSON Schema.
   - `hera-callback-answer-via-helper`: no `Effect.isEffect` (any spelling) or `instanceof Promise` in `src/` outside `src/core/fn/callback-result.ts`; a Workers RPC promise answers true to the first and false to the second, so sort a callback's answer with `isThenable` / `isEffectResult` / `liftCallbackResult`.
   - `hera-no-step-race`: no `Effect.race*`, `Effect.timeout*`, `Promise.race` or `Promise.any` over a workflow step (`step.do`, `step.waitForEvent`, `step.sleep`, `step.sleepUntil`), because a replay can settle it differently; race the effects inside one `step.do`, or use the step's own `timeout`.
4. **Effect Lint Policy (`tsconfig.effect.json`)**:
   - `bun run lint:effect` runs the `@effect/tsgo` rules over `src/`. The policy names every rule the installed version ships as `error`, `warning` or `off` (both `error` and `warning` fail); `scripts/effect-lint-policy.ts` fails on a missing, unknown or softer entry, so an upgrade answers for its new rules.
   - `apiStabilityLeak`: no exported type exposes an `@stability unstable` or `experimental` Effect type. A deliberate internal use is named in `allowedUnstableApis`, under `overrides` for the paths that wrap it: `effect/crypto` in `src/core/crypto/` and `src/core/jws/`, `effect/jose` in `src/core/jws/`, `effect/ai` and `effect/http` in `src/server/mcp/` (its exports carry `@stability unstable`). Import the Hera wrapper anywhere else.
   - An exception in source is `// @effect-diagnostics-next-line <rule>:off` under a line giving its reason.
5. **Documentation Parity**:
   - Any new public export or subpath must update `README.md`, `docs/README.md`, and the corresponding guide under `docs/guides/`.
   - `test/hygiene/repo-layout.test.ts` verifies that all required docs exist and every relative markdown link resolves.
   - A changelog entry is a new file `changelog.d/<slug>.<category>.md`, never a line in `CHANGELOG.md` (`test/hygiene/changelog.test.ts`).
6. **Public Tree**:
   - The public tree is `git archive <ref>`: every tracked file except the `export-ignore` paths in `.gitattributes` (write them in the `/dir/**` form). Shipped files carry no tracker key (`ABC-123` shape outside public standards), no private register label (`PRD-…`, `NFR-…`), no private-org URL and no internal product name. Provenance belongs in the tracker and the PR, not in code prose.
   - `test/hygiene/public-tree.test.ts` scans every shipped file and prints `path:line [rule]`. Internal names and private tracker prefixes are held as SHA-256 digests; add one with `printf '%s' <name> | shasum -a 256`.
   - `.gitleaks.toml` is the default rules with no allowlist: every scanner-shaped test fixture is assembled at run time (`test/fixtures/provider-tokens.ts` or a `join`), so no source line holds a whole token; CI runs gitleaks over the archived tree.

## Verification Commands

Always run all three gates before committing or opening a PR:

```bash
bun run typecheck   # tsc --noEmit
bun run lint        # tsc --noEmit, lint:effect (tsconfig.effect.json), ast-grep scan and ast-grep test
bun run test        # vitest run
```
