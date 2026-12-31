# `@sibylline-labs/hera` Documentation

Welcome to the documentation for `@sibylline-labs/hera`, the shared Effect v4 LTS runtime spine for TypeScript Cloudflare Worker services and Bun/Node CLIs.

## New Here?

- [**Start here**](START-HERE.md): what Hera is, why it exists and the mental model, on one page.
- [**Day-1 setup**](DAY-ONE-SETUP.md): a first route, test and CLI in an empty project, a checkout of Hera, and a "how do I" table.
- [**Glossary**](GLOSSARY.md): the words these docs use in a particular way.
- [**Changing Hera**](dev/CHANGING-HERA.md): one change to this repository, from edit to pull request.

## Core Concepts & Architecture

- [**Architecture & Plane Isolation**](ARCHITECTURE.md) — How Hera separates `core`, `server`, `cli`, and `testing` planes, enforces compile-time auth progression (`HeraPublicCtx` -> `HeraAuthedCtx` -> `HeraTenantCtx`), and confines `Effect.run*` to framework boundaries.
- [**Error Catalog, Error Envelope & CLI Exit Codes**](ERRORS.md) — Closed-catalog `HeraError` codes, `HeraError.define`, per-service domain codes (`HeraError.codes`), RFC 7807 `application/problem+json` error responses (`code` as an extension member), value-stripping validation errors, and deterministic `ErisError` exit codes (`1` operational, `2` usage, `3` precondition, `124` timeout).
- [**Repository Layout & Contributor Hygiene**](dev/LAYOUT.md) — Complete `src/` directory map, the ≤300-line file ceiling, leaf-helper extraction rules, and `ast-grep` boundary checks.
- [**Releasing & npm Publishing**](dev/RELEASING.md) — The `0.x` stability policy, tagging releases, the OIDC trusted-publishing workflow, the npm tarball allowlist, and provenance verification.
- [**License, Contributing, Security and Changelog**](../CONTRIBUTING.md) — MIT ([LICENSE](../LICENSE)), the contribution policy, private vulnerability reports ([SECURITY.md](../SECURITY.md)) and the release history ([CHANGELOG.md](../CHANGELOG.md)).

## Subpath & Ambient-Type Reference

- [**Package Exports Matrix**](#package-exports-matrix) — every `@sibylline-labs/hera/*` entrypoint, its plane, and primary exports.
- [**Optional peer dependencies**](#optional-peer-dependencies) — `effect` is the only hard dependency; `/agent*` peers are optional.
- [**Ambient types per subpath**](#ambient-types-per-subpath) — which subpaths typecheck with no ambient types, which need `@cloudflare/workers-types`, and which need Node types. `test/consumers/{pure,worker,cli,testing,testing-do}` enforce it in `bun run typecheck`.

## Feature Guides

1. [**Schemas, Branded IDs & 3-State Configuration (`HeraSchema`, `HeraConfig`)**](guides/schema-and-config.md)
   - Branded identifiers (`OrgId`, `ActorId`, `RequestId`, `Ulid`, `Srn`, `EnvName`, `ServiceName`, `KeyName`, `GcpProjectId`, `LogfireProject`, `ErrorSlug`, `HeraSchema.brandedId`)
   - ULID minting: `mintPrefixed(prefix)` for `<prefix>_<ULID>`, `mintUlid`, and the deterministic `ulidFrom(ms, bytes)` ([guide](guides/schema-and-config.md#minting-ids-mintprefixed-mintulid-ulidfrom))
   - Value-stripping decoders (`HeraSchema.decode`, `HeraSchema.decodeResult`) that never leak rejected input values into logs or error responses, strict twins (`HeraSchema.decodeResultStrict`) that refuse unknown keys in operator-authored config, `HeraSchema.closedRecord` for records that refuse invalid own keys under every decoder without closing nested structs, and `HeraSchema.closedStruct` for structs that refuse undeclared own keys the same way
   - 3-state (`Unconfigured` / `Invalid` / `Valid`) config readers (`HeraConfig.secret`, `HeraConfig.hexKey`, `HeraConfig.keyring`) with versioned keyrings and a `legacy` single-base64-key fallback while the keyring is unset ([guide](guides/schema-and-config.md#moving-from-one-key-to-a-keyring-legacy)).
   - Operational dials (`HeraConfig.dials`, `HeraConfig.dialReaders`): one JSON-object Logfire managed variable merged over code defaults, key by key; every failure answers all defaults with its reason; one reader per `(base, token)`, no fetch without a base ([guide](guides/schema-and-config.md#dial-groups-heraconfigdials))
   - Product wire contracts live outside the framework, in a package that takes Hera as a peer ([guide](guides/schema-and-config.md#3-wire-contracts-live-outside-the-framework)).
2. [**Worker Routes, Routers, Doors, Webhooks, Auth Progression, Typed RPC & Queue Event Flows (`Hera.publicRoute`, `Hera.authedRoute`, `Hera.router`, `Hera.defineEntrypoint`, `HeraWebhook`, `Hera.rpcClient`, `Hera.httpRpcMethod`, `Hera.queueConsumer`, `Hera.queueProducer`)**](guides/workers-and-routes.md)
   - Compile-time route capability gates and HTTP boundary builders (`publicRoute`, `authedRoute`, `tenantRoute`)
   - Authority-guarded routes (`authedRoute({ authority: { verb, credential, params?, verifier } })`): the `HeraAuthorityVerifier` port runs before the handler, which receives `HeraAuthorityCtx<V>` on a grant; a refusal is `403` problem+json with the verifier's code ([guide](guides/workers-and-routes.md#authority-guarded-routes-authority))
   - Request-body cap (`maxBodyBytes` → `413 payload_too_large` before decode) and opt-in form-urlencoded bodies (`bodyFormat: "json-or-form"`) ([guide](guides/workers-and-routes.md#capping-and-decoding-the-request-body-maxbodybytes-bodyformat))
   - Method + path routing over a route table (`router`, problem+json `404 route_not_found` / `405 method_not_allowed` with `Allow`) and gateway prefix rows (`prefixRouter`, segment-boundary match, per-method access), plus the pure matchers `matchRoutePath` and `matchPrefixRoute`, and `resolveRequestId(request, override?, source?)` (the boundary's own `req_<ULID>` resolution, for building `invokeOptions.tenant`; `"external"` always mints)
   - Legacy door descriptors (`defineEntrypoint`; new code uses `defineDoor`): a frozen `{ door, exposure?, auth, principals, impact_floor?, calls? }` attached as `door` on `router` / `prefixRouter` (read back as `.door`) or declared as a module-level const for a per-request closure; Pragma 0.x reads it statically into an `srn:entrypoint:<service>/<door>` node and runs its auth gates over it ([guide](guides/workers-and-routes.md#declaring-a-door-heradefineentrypoint))
   - Success replies: a returned value is wrapped as `{ ok, data, request_id }`; `HeraHttp.raw(value, { status, cacheControl })` answers the bare JSON value instead (`no-store` by default)
   - Signed-webhook verification (`HeraWebhook.verifyHmac`): constant-time HMAC over the raw body against any key of a secret set (strings or a `Keyring`, for rotation), optional header, signature-header (`parse`) or body timestamp tolerance, the `HeraWebhook.stripe` preset, a body cap, and one fixed `401 invalid_signature` whose reason only `HeraWebhook.refusalReason` reads ([guide](guides/workers-and-routes.md#verifying-signed-webhooks-herawebhookverifyhmac))
   - Scope enforcement (`scopes`, `anyOfScopes`), principal kind checks (`actorKind`), and defect sanitization (`503 internal_unavailable`)
   - Worker-to-Worker RPC (`rpcMethod`, `rpcClient`) with `{ ok }` wire envelopes, `HeraError` rehydration, and `503 <service>_unavailable` transport mapping. A handler that declares its errors gives the method's result type their codes. Retry is opt-in (`retry: { attempts, backoff, timeoutMs, isRetryable }`); `fields.retryable` is always reported. With `propagate: true` a call carries the caller's request id, org/actor log correlation and W3C `traceparent` / `baggage`, and the callee's span parents under the caller's; the default sends the caller's arguments untouched.
   - HTTP over RPC (`httpRpcMethod`, `httpRpcClient`, `HttpRpcRequest` / `HttpRpcReply` and their dual-read converters): a service binding forwards HTTP as structured-clone envelopes, so no `Request` or `Response` stream crosses it (cloudflare/workerd#8674); bodies are capped at 25 MiB by default, `413` / `502` past the cap.
   - Cloudflare Queues consumers (`queueConsumer`): per-message Effect Schema decode (an undecodable message goes to `batch.invalid`, never poisoning the batch), `ackAll` on success, `retryAll({ delaySeconds })` on a `fields.retryable` error, `retryAll` + a class-name-only log line on a defect, and one `SpanLink` per producer trace for bodies sent with `HeraOutbox.queueSink({ trace: true })` ([guide](guides/workers-and-routes.md#3-queue-consumers-heraqueueconsumer)). `settle: "message"` or `settle: "group"` (with `groupBy`) acks or retries each message or group from its own handler exit ([guide](guides/workers-and-routes.md#settling-messages-one-by-one-settle-message-settle-group)).
   - Declared event flows (`defineEventProducer`, `defineEventConsumer`, `queueProducer`, `queueConsumer({ flow })`): literal descriptors pragma reads statically into `emits` / `consumes` edges, a typed producer that sends only its declared kinds (`bad_request` otherwise, before any send), and the consumer flow carried on the handler as `.flow` ([guide](guides/workers-and-routes.md#declared-event-flows-heradefineeventproducer-heradefineeventconsumer-heraqueueproducer))
3. [**Multi-Tenant Durable Objects (`TenantDurableObject`, `KeyedDurableObject`, `SyncTx`, jobs)**](guides/durable-objects.md)
   - Tenant naming (`getTenantStub` names the object by the raw `OrgId`, or `org:<orgId>` with `useOrgPrefix`; `orgDoName`, `parseOrgDoName`), per-run naming (`runKeyed: true`; `orgRunDoName`, `parseOrgRunDoName`, `getTenantRunStub`) and fail-closed tenant identity verification
   - Monotonic SQLite migrations, applied lazily on the first write (construction and reads write nothing), with legacy-ledger adoption (`legacyMigrationLedger`)
   - One alarm owner per object (`AlarmDriver`, `runCompositePass()` for a host job such as an `agents` `Lifecycle`) and `purgeStorage()`.
   - Alarm passes that outlive an invocation (`alarmHandoffMs`), a floor under durable arms with an in-memory early timer (`alarmMinDelayMs`), and concurrent due jobs and operations (`alarmJobConcurrency`).
   - Named jobs on that alarm (`this.jobs`), rows per key under one job name, each with its own cron (`jobs.schedule(name, key, when)`), and `jobs.runNow(name)` ([guide](guides/durable-objects.md#7-named-jobs-thisjobs-static-jobs)).
   - Synchronous SQLite transactions (`this.db.transactSync` / `this.db.transactWithOutbox` over `SyncTx` effects) with atomic outbox staging (`tx.enqueueOutbox`) and composite alarm draining.
   - Ordered enqueues: `tx.enqueueOutbox({ ordered: true, ... })` takes a persistent per-object sequence number (`record.seq`) in the transaction, and `HeraOutbox.seedSequenceSql` carries an existing counter over ([guide](guides/durable-objects.md#ordered-enqueues-a-per-object-sequence-ordered-true)).
   - Queue delivery for the outbox: `HeraOutbox.queueSink` sends each batch in chunks that fit Cloudflare Queues' limits and rejects a record too large for one message ([guide](guides/durable-objects.md#5-sending-the-outbox-to-a-queue-heraoutboxqueuesink)).
   - Latest state per key: `tx.stageState({ channel, key, payload })` keeps one pending row per key under a version that only grows, and `deliverStateOutboxBatch` retries it until the receiver takes it, with `hera.state_outbox.stalled` past a threshold ([guide](guides/durable-objects.md#the-latest-state-of-a-key-txstagestate)).
   - Durable operations: `tx.enqueueOperation({ id, op, payload })` registers a keyed chain of external calls that the alarm runs to a stored result, with payload-checked idempotency, `ctx.memoize` steps, a timeout and fencing per attempt, `retentionMs` on completed ones, a fresh retry budget when `deployVersion` changes, payloads split from 2 KiB, and `this.operations` for results and purge ([guide](guides/durable-objects.md#12-durable-operations-txenqueueoperation-static-operations)).
   - `HeraDurableCache`: successful lookups kept in the object's SQLite, so an upstream outage does not reach an object that was evicted.
   - `HeraDurableSocket`: WebSockets that stay open while the object hibernates, with a schema-typed attachment, an inbound frame allowlist, replacement and close by tag, an edge ping, guarded broadcasts and an optional replay buffer with a resync signal ([guide](guides/durable-objects.md#14-hibernating-websockets-heradurablesocket)).
   - Failing records: per-record sink results (`HeraOutboxDeliveryReport`), a dead-letter table after `outboxMaxAttempts` with a `hera.outbox.dead_lettered` error line, inspect and replay (`getDeadLetteredOutboxRecords`, `replayDeadLetteredOutbox`), and `outboxOrdering` (`strict` or `independent`) ([guide](guides/durable-objects.md#4-the-composite-alarm)).
   - Plain-stub doors: `this.runDoor` / `runDoor` run a raw-value door as one telemetry invocation parented under the caller's marked meta, with `within` joining nested runtimes; `propagatingStub` appends that meta on the caller's side (`HeraFilledStub<T>`, `givenOptional`) ([guide](guides/durable-objects.md#10-plain-stub-doors-rundoor-propagatingstub)). A door marked `{ uninitialized: () => value }` never creates storage on an untouched or purged object, and `storageCreation: "creating-doors"` refuses every first write outside a door marked `{ creates: true }` ([guide](guides/durable-objects.md#doors-that-never-create-storage)).
   - SQL cost: every `this.db` statement and transaction, and every statement `Hera.agent` runs itself, is metered on its cursor counts, and one at or over `rowsRead >= 250` / `rowsWritten >= 50` (overridable with `sqlCost`) writes a `hera.sql_hot_query` warn line carrying only `{ op, rows_read, rows_written, sql_shape }`, the shape literal-free (`normalizeSqlShape`) ([guide](guides/durable-objects.md#11-sql-cost-and-herasql_hot_query)).
   - State machines: `HeraStateMachine.define` declares a table's lifecycle graph; the compiler refuses unreachable and stranded states, and `transition` is a compare-and-set `UPDATE … RETURNING` that resolves `{ matched, count }` ([guide](guides/durable-objects.md#9-state-machines-herastatemachinedefine)).
4. [**CLI Runtime, Process Runner, Atomic Filesystem & HTTP (`HeraCli`, `HeraHttp`)**](guides/cli-and-http.md)
   - Granular CLI subpaths (`/cli/errors`, `/cli/manifest`, `/cli/fs`, `/cli/process`, `/cli/runtime`), the `scrubFreeText` classes and `registerTokenPrefixes` for a CLI's own tokens, identity-checked `DirLock` removal (inode + pid, under a `.break` mutex), and seconds-based `forEachBounded` env deadlines ([guide](guides/cli-and-http.md))
   - Typed CLI verbs (`HeraCli.verb`) with `HeraCliCtx` and `ErisError` failure blocks (`ERROR` / `slug:` / `fix:` / `docs:`)
   - A CLI declared once (`HeraCli.program` over `@sibylline-labs/hera/cli/manifest`): each verb's flags, operands and lazy handler in one spec, from which routing, strict argv (exit `2`, slugged), `--help`, `eris-help/1` help-json with flag summaries, docs and deterministic bash/zsh completion derive; `runPure` answers help and completion with no handler loaded; plugins extend another plugin's verb with flags and typed hook points (`HeraCli.hookPoint`, `HeraCli.hook`, `HeraCli.on`) ([guide](guides/cli-and-http.md#declaring-a-cli-once-heracliprogram))
   - Authority-guarded verbs (`authority: { verb, credential, params?, verifier }`): the `HeraAuthorityVerifier` port runs before the handler, which receives `HeraAuthorityCtx<V>` on a grant; a refusal exits `3` with the verifier's code, and `HeraTest.authority(spec)` fakes the verifier ([guide](guides/cli-and-http.md#authority-guarded-verbs-authority))
   - Subprocess supervision (`HeraCli.Runner`) with process-tree inspection and `SIGTERM` -> `SIGKILL` escalation; `spawnDetached` for a child that outlives the CLI, and `runInteractive` for one that takes over the terminal and gives it back ([guide](guides/cli-and-http.md#2-subprocess-supervision--process-tree-termination-heraclirunner))
   - Atomic single-file writes (`writeFileAtomic`), crash- and signal-safe `.env` + `.secret.env` (+ `.dev.vars`) set writes (`AtomicPairWriter`), whole-directory swaps (`swapDirAtomic`) and stale-PID-aware directory locks (`DirLock`)
   - A bearer-origin check (`HeraHttp.bearerOrigin`: `https:` anywhere, `http:` only on `localhost`, `127.0.0.1` or `[::1]`, anything else a typed refusal) ([guide](guides/cli-and-http.md#may-a-bearer-go-here-herahttpbearerorigin))
   - Whole-exchange timeout HTTP client (`HeraHttp.request`, binary `HeraHttp.requestBytes`, fail-closed `redirect: "refuse"` / `"manual"` refusal and explicit `allowRedirect: true` inspection) with bounded body streaming and RFC 9110 `Retry-After` parsing.
   - A gzip decode that stops at a byte limit (`HeraHttp.gunzipBounded`, `HeraHttp.gunzipBase64Bounded`: `null` once the output passes the limit, the decoder cancelled so a gzip bomb costs no memory) ([guide](guides/cli-and-http.md#bounded-gzip-decode-herahttpgunzipbounded))
   - A Server-Sent Events route reply (`HeraHttp.sse`: `data:` frames, idle `:` keepalives on the fiber's clock, an optional `[DONE]` sentinel, a static-message error frame instead of the sentinel on a mid-stream failure, and `disconnect` / body cancel aborting the source's signal) ([guide](guides/cli-and-http.md#server-sent-events-herahttpsse))
   - A Server-Sent Events body reader (`HeraHttp.sseRead`: an `AsyncIterable` of `data:` payloads, a byte cap per event and for the whole body, a typed `HeraSseReadError` for a stream cut off before its end or its `[DONE]` sentinel, and an abort that cancels the body) ([guide](guides/cli-and-http.md#reading-server-sent-events-herahttpsseread))
   - A refusal reader (`HeraHttp.readRefusal`, and `HeraHttp.readReply` with a schema for the success body): problem+json or the older `{ error: { code, message } }` back into its status, code, request id and retry delay, never throwing on a response, with the upstream's own text `Redacted` ([guide](guides/cli-and-http.md#reading-a-refusal-back-herahttpreadrefusal-herahttpreadreply))
   - A handler-callable capped request-body read (`HeraHttp.readBody`: the route cap's own reader, run after the handler's gates, failing with a typed `HeraBodyReadError` `too_large` / `malformed`) ([guide](guides/cli-and-http.md#reading-a-capped-request-body-in-a-handler-herahttpreadbody))
   - GraphQL over the same exchange (`HeraHttp.graphql`: `errors[]` is a typed `GraphqlError`, `data` is schema-decoded) a create under a client-chosen id that never writes twice (`HeraHttp.createOnce`: `Created`, or `Found` by reading the id back after a failed create, `conflict` when another write holds it, the create's own error when nothing does), every page of a GraphQL connection or a typed failure, never a partial list (`HeraHttp.connectionPages`: a per-page hook for a fresh lease, a cap that fails `truncated`, a missing `pageInfo` or `endCursor` rejected), and an OAuth 2.0 client (`HeraOAuth2.client`: `exchangeCode` / `refresh` / `revoke`, typed `invalid_grant` / `invalid_client` / `upstream`).
5. [**Guided Step TUI (`HeraTui`, `@sibylline-labs/hera/tui`)**](guides/tui.md)
   - `prompt` / `select` / `confirm` steps with answers typed from the step list, run over an injected `TuiIo`
   - Lazy (nothing in `src/` imports it) and dependency-free, so public eris vendors it flat
   - Headless driving with `HeraTui.scriptedIo` for tests.
6. [**Structured Logging (`createHeraLogger`, `HeraEventLogger`)**](guides/logging.md)
   - Typed event registries (`createHeraLogger({ service, events })`), with an Effect surface and a `void` `sync` twin
   - Credential redaction by key name and by value shape (`sib_`, `lin_`, `Bearer`, 64-hex) replaced in place, plus consumer `secretKeys` / `secretShapes`; opt-in `errorMessages: "scrubbed"` keeps an error's reason, scrubbed then bounded
   - Never-throw writes: degraded `log_error` lines that keep the event and `org_id`.
7. [**Testing with `HeraTest` (`@sibylline-labs/hera/testing`)**](guides/testing.md)
   - Deterministic Effect test runner (`HeraTest.runTest`, `HeraTest.layer`) and controllable clock (`advanceClock`, `setClock`)
   - Route and RPC test doubles (`makeTestRouteRequest`, `makeTestRpcDouble`, `parseProblemDetailsResponse`)
   - Telemetry capture (`HeraTest.telemetry()`): a real `HeraTelemetry` posting to an in-memory OTLP host, read back with `spans()` and `logs()`
   - Call and Effect spies: `HeraTest.spy` is `effect/testing/Spy` ([guide](guides/testing.md#spies-heratestspy))
   - In-memory SQLite Durable Object harness (`makeTestTenantDoHarness`, `inspectOutbox`, `inspectStateOutbox`, `triggerAlarm`), hibernatable test WebSockets (`HeraTest.socketPair()`) and a SQL cost collector for budgets (`HeraTest.sqlCost()`) from `@sibylline-labs/hera/testing/durable-object`; `HeraTest.sqlCost()` alone, loadable in workerd, from `@sibylline-labs/hera/testing/sql-cost`.
   - Deterministic simulation from `@sibylline-labs/hera/testing/dst`: seeded interleavings with injected crashes, duplicates, lost replies and clock skew, shrunk to a minimal counterexample with a repro command. It also runs in a browser ([guide](guides/testing.md#7-deterministic-simulation-sibylline-labsheratestingdst)). A checked-in `dst-regressions.json` corpus runs first on every pull request, and a nightly 10,000-seed fuzz files a `[DST]` issue for a failure ([guide](guides/testing.md#71-obligations-sibylline-labsheratestingdstobligations)). Rail twins from `@sibylline-labs/hera/testing/dst/twins` stand in for a card issuer, a money rail and a merchant ([guide](guides/testing.md#72-rail-twins-sibylline-labsheratestingdsttwins)).
   - `cloudflare:workers` and `cloudflare:workflows` stubs for vitest and `bun test` (`@sibylline-labs/hera/testing/cloudflare-workers`, `/testing/cloudflare-workflows`, `/testing/bun-preload`).
8. [**Rate Limiting (`HeraRateLimit`)**](guides/rate-limiting.md)
   - Pure token-bucket arithmetic (`HeraRateLimit.bucket`: `refill`, `waitMs`, `take`, `give`, `drained`) and a Clock-timed in-memory bucket (`HeraRateLimit.memory`)
   - A keyed map of in-memory buckets with a hard key cap that reclaims buckets refilled to capacity (`HeraRateLimit.keyed`)
   - A tenant Durable Object bucket spent inside `transactSync` that survives eviction (`HeraRateLimit.sqlStore`)
   - A Cloudflare `RateLimit` binding wrapper (`HeraRateLimit.binding`), fail-open by default or fail-closed with `onUnavailable: "refuse"`; every limiter refuses `rate_limited` with `retryAfter >= 1`.
9. [**Object Store (`HeraObjectStore`, `@sibylline-labs/hera/object-store`)**](guides/object-store.md)
   - R2 over its S3-compatible endpoint (`HeraObjectStore.r2S3`): `get` / `put` / `head` / `list` with unquoted etags, `ifMatch` / `ifNoneMatch: "*"` conditional writes and `customMetadata`, SigV4-signed over `HeraHttp.requestBytes`
   - Credentials derived from a Cloudflare API token (`HeraObjectStore.credentialsFromApiToken`), `Redacted` end to end
   - A failed precondition is the closed `precondition_failed` (412); every other failure is `rate_limited`, `invalid_request` or `upstream_error`
   - `HeraTest.objectStore()`: the in-memory fake, held to the same contract suite as the R2 transport.
10. [**OpenAPI Documents (`HeraOpenApi`, `@sibylline-labs/hera/openapi`)**](guides/openapi.md)
   - `HeraOpenApi.document(spec)`: OpenAPI 3.1.0 from a table of operations whose params, query, body and responses are Effect schemas
   - One `components.schemas` pool; two different schemas under one identifier throw, identical ones dedupe
   - Deterministic output (sorted paths, methods and component names), so a regenerated spec diffs only on a contract change
11. [**Caching (`HeraCache`)**](guides/caching.md)
   - `HeraCache.make({ ttlMs, negativeTtlMs?, maxEntries?, lookup })` → `{ get, invalidate, clear }`: a keyed TTL cache of settled answers per isolate, timed by the Effect `Clock`
   - Opt-in stale serving: `staleMs` answers an old success while `scheduleRefresh` refreshes it, `staleIfErrorMs` answers it when a lookup fails with its typed error, and `onStaleServe` reports each one. Not for checks that grant access.
   - `store` puts a slower tier behind it; in a Durable Object, `HeraDurableCache.tiered` keeps successes in SQLite across evictions.
   - Each miss looks up in the caller's own fiber (no shared flight); typed failures are held for `negativeTtlMs`, defects and interruptions never; LRU eviction at `maxEntries`
   - A lookup takes no services (the tenant goes in the key); `HeraConfig.managedVariables` runs on it.
12. [**Agent Telemetry (`HeraAgentTelemetry`, `@sibylline-labs/hera/agent/telemetry`)**](guides/agent-telemetry.md)
   - A Pi `TelemetryContext` whose spans are scrubbed on end, filtered to GenAI, and leave as OTLP/JSON to `${baseUrl}/v1/traces` through `HeraTelemetry`'s exporter (no OpenTelemetry package), under `deployment.environment.name`
   - Gitleaks-shaped scrubbing; full GenAI content (instructions, messages with reasoning, tool arguments and results) only for `contentExport: true`; only `invoke_agent`, `chat` and `execute_tool` spans export (at most 17 per 8-turn run)
   - A pipeline built lazily per instance, nothing shared between instances; errored spans carry a scrubbed `exception` and `logfire.exception.fingerprint`; Pi's `pi.ai.block` events are dropped; export failures resolve with a closed outcome.
13. [**Agents (`Hera.agent`, `Hera.agentTool`, `HeraAgentEgress`, `@sibylline-labs/hera/agent`)**](guides/agent.md)
   - `agents` and `@earendil-works/*` are optional peers: a consumer of `/agent`, `/agent/telemetry` or `/testing/agent` installs them itself at the pinned versions ([guide](guides/agent.md))
   - `Hera.agent(def)`: Pi Durable on a `TenantDurableObject`, with Lifecycle installed lazily and Hera's composite pass as its one host job. It has `submit` / `cancel` / `waitingTools` / `decideTool` / `dispose` doors, and `purgeStorage()` runs dispose → deleteAll → abort
   - `Hera.agentTool`: Effect Schema input decoded strictly from the model's raw arguments (Pi coerces), `replay: "safe"` by default, `callId` passed to the handler; `recover` answers a call an eviction interrupted instead of running it twice; lint `hera-agent-tool-via-hera`
   - `capabilities`: tools, prompt slots (text or an Effect stored per operation, `null` clears) and tool plans (`waiting` / `blocked` / `ready`, `counted`) composed in order
   - `HeraAgentEgress`: the Gemini API via the AI Gateway `google-ai-studio` route, a host allowlist, one meter row per request keyed by `cf-aig-log-id`, and `cf-aig-authorization` only when a gateway token is set; `HeraAgentTest` scripts the model in tests.
   - `variables` / `modelVariable`: an agent asks for a tier (`flash`, `general`, `frontier`) and an effort; each new run reads the tier table (`agents_model_tiers`) and its own variable, and is pinned to the model they give; `HeraAgentModelDial` (`@sibylline-labs/hera/agent/models`) is the same dial for a Worker with no agent
14. [**Feature Flags (`HeraFlags`, `@sibylline-labs/hera/flags`)**](guides/flags.md)
   - `HeraFlags.ofrep({ token, base, ttlMs?, staleIfErrorMs?, timeoutMs?, maxContexts? })` → `{ bool, value, evaluate }`: per-org flags from Logfire managed variables over OFREP, the org as `targetingKey` and `org_id`
   - One bulk read per context per TTL in a reader-owned `HeraCache`, revalidated with the context's `ETag`; `base` is required
   - Every failure answers the code fallback with one closed `reason` and one `hera.flags.fallback` warn per cause per window
   - `HeraTest.flags(spec)`: the in-memory reader on the same fallback path, with `set` and `setUnreachable`.
15. [**Telemetry (`HeraTelemetry`, `Hera.worker`, `@sibylline-labs/hera/telemetry`)**](guides/telemetry.md)
   - `HeraTelemetry.make(config)` per isolate, `begin` per invocation: Effect `Tracer` + `Logger` into a 48-span / 32-record ring, OTLP/JSON posted only inside `waitUntil`
   - Tail promotion on an `error` record, 5xx, defect or slow run; `warn`/`error` records always export on their own; `source: "external"` ignores the caller's `traceparent`
   - `scrubExceptionStack` (line 1 `Name: [REDACTED]`) and `logfire.exception.fingerprint`; a token without `baseUrl` is refused
   - `HeraTelemetry.fromEnv(options)` reads the environment, version and sink from a Worker's env, one instance per isolate; `forkInvocation` runs background work as its own invocation under one `waitUntil`
   - `resolveEdgeTraceContext` and `traceparentOf` for a public edge: an outside caller picks neither the trace id nor the sampled bit; `currentTraceparent` for an outgoing call
   - Plain-stub Durable Object doors (`runDoor`, `propagatingStub`) trace raw-value calls under the caller's `traceparent` ([guide](guides/durable-objects.md#10-plain-stub-doors-rundoor-propagatingstub))
   - `Hera.worker` guards `fetch` / `queue` / `scheduled` and `ctx.waitUntil` so no raw exception text reaches the runtime.
16. [**HAL Steering (`HeraHal`, `HeraCli.hal`, `@sibylline-labs/hera/hal`)**](guides/hal.md)
   - One `_links` contract (`self`, `docs`, `next`, `auth`, `support`, namespaced `<ns>:<name>` rels) with typed action links (`tool` / `verb` + `args`, never shell text)
   - `LinksMode` budgets (`full`, `next`, `none`) applied by the pure `shapeHalResponse` / `shapeHalLinks`; `_links` is omitted, never `{}`, when no link survives
   - `HeraCli.hal.resolveAction` turns a `--json` response's `next` link into argv against a verb allowlist, refusing anything else
   - `HeraHal.resolveNext({ candidates, fallback, choose })`: a model or a rule picks `next` by candidate key, never by URL or args; a slow, failed or unknown answer yields the static fallback
17. [**Ambient Agents (`HeraAmbient`, `@sibylline-labs/hera/ambient`)**](guides/ambient.md)
   - `HeraAmbient.burstWindow` (`HeraBurstWindow`): event dedup, once-only claims, bursts that flush on quiet, window, cap or summon, and payloads deleted on settle or after the last lease
   - `HeraAmbient.permit` (`HeraAmbientPermit`): per-scope posture (`shadow` by default, and always for a scope that is not `internal`), daily budgets, `mute`, proposals with one live claim and a `proposalStatus` read, the invited kinds for posts somebody asked for, and floors that rise on bad feedback
   - `HeraAmbient.params` (`defineAmbientParams`): closed 0 to 100 control settings with org defaults, scope overrides, an `untrusted` ceiling, `set` / `adjust` / `reset`, a sorted `formatPromptBlock`, and `paramsToolContracts` (`get_settings`, `set_setting`) for any agent host
   - `nextFlushAt` and `nextExpiryAt` feed the object's own jobs; nothing here arms an alarm
   - `AmbientConsumer`, `AmbientContextualiser`, `AmbientDecider`, `AmbientEscalator`: types for the pipeline, with trust and privacy left to the consumer

18. [**Signed Tokens (`HeraJws`)**](guides/jws.md)
   - `HeraJws.signer(status)`: compact ES256 JWS under the highest version of a `HeraConfig.keyring` of P-256 keys, with `kid` = the version
   - `signer.jwks`: the public key set of every version, so a token signed before a rotation still verifies
   - WebCrypto only; a failure is `HeraConfigError` (`unconfigured` or `invalid`) and never holds key material.
19. [**Typed Boundary Primitives (`HeraV1`, `@sibylline-labs/hera/v1`, `@sibylline-labs/hera/v1/descriptors`)**](guides/v1-boundaries.md)
   - Flat 8-scheme SRN grammar (`svc`, `door`, `res`, `obj`, `wire`, `secret`, `flag`, `config`) including `srn:wire:` envelopes and `srn:obj:http/raw@1` (`OPAQUE_HTTP_RAW_SRN`, `wrapOpaqueHttpRaw`)
   - Unforgeable phantom brands (`ObjValue`, `EnvelopeValue`, `OpaqueHttpRaw`), `defineObject` (with `terminal?: boolean`, `independent?: boolean`, `order`, `alias`, `derived_from`, entry-only `.wrap`), and `defineEnvelope` (with typed `refusals`)
   - Zero-overhead `(d) => d` identity descriptors (`defineTransition`, `defineDoor`, `defineClient`) with compile-time boundary state and uniform wire-envelope checking, bundling to zero runtime bytes under `esbuild` / Vite
   - Effectful server runtime boundaries (`verifier`, `doorRouter`, `queueDoor`, cast-free `bffClient` supporting curried phantom `bffClient<Env>()(...)` and single-call `send<T, Env>(...)`, `rpcBoundary`, and `queueClient`)
   - `Hera.createWorker(service, handlers, { clients })`: a Worker wired from its Pragma 2.0 `defineService` spec, with one handler per door, only the declared clients, and `ctx.tenantDo(binding)` for the org's own Durable Objects
   - `Hera.verifiedOrg(verifier(...))`: the proof of the caller's org that a worker's `dispatch` takes in place of an `OrgId` (`ctx.verifiedOrg` in an authed route)
   - `Minted<Obj, State>` (only a `verifier` produces one) and the opaque `CustodyTagged<Tag>`
20. [**Decisions (`Hera.decision`)**](guides/decision.md)
   - `Hera.decision({ url, apiKey })` → `ask({ input, questions })`: 1 to 20 `noul`, `choice` or `score` questions answered in one Gemini Decisions API call
   - Fails open: no error channel, one try under 1200 ms, and every failure is `{ _tag: "FailedOpen", reason }`
   - `input` is scrubbed of credentials and capped at 6 KiB before anything is sent
21. [**Workflows (`Hera.workflow`, `Hera.nonRetryable`, `@sibylline-labs/hera/workflow`)**](guides/workflows.md)
   - A Cloudflare Workflow whose `run` and steps are Effects: `step.do`, `step.waitForEvent`, `step.sleep`, `step.sleepUntil`
   - A 4xx refusal or `Hera.nonRetryable(error)` ends a step at its first attempt; `run` reads the failed step's `reason`, on a replay too
   - A result or event over 1 MiB, a result that is not plain data and a malformed event type are refused locally as in production

---

### Package Exports Matrix

| Export Path | Plane | Primary Symbols | Description |
|---|---|---|---|
| `@sibylline-labs/hera` | Core + Server | `Hera`, `HeraSchema`, `HeraConfig`, `HeraError`, `HeraPublicCtx`, `HeraAuthedCtx`, `HeraTenantCtx`, `HeraLogger`, `HeraHttp`, `HeraWebhook`, `HeraRateLimit`, `HeraCache`, `HeraJws`, `Hera.decision`, `TenantDurableObject`, `KeyedDurableObject`, `SyncTx`, `HeraStateMachine` | Default Worker/Server + Core entrypoint (never exports CLI or Testing) |
| `@sibylline-labs/hera/v1` | Core + Server | `HeraV1`, `defineObject`, `defineEnvelope`, `defineTransition`, `verifier`, `defineDoor`, `doorRouter`, `queueDoor`, `defineClient`, `bffClient`, `rpcBoundary`, `queueClient`, `OPAQUE_HTTP_RAW_SRN`, `wrapOpaqueHttpRaw` | Pragma 1.0 typed state-machine boundary primitives, cast-free BFF client, Effect RPC boundary, and queue round-trip doors |
| `@sibylline-labs/hera/v1/descriptors` | Core | `defineObject`, `defineEnvelope`, `defineTransition`, `defineDoor`, `defineClient`, `parseSrnV1`, `OPAQUE_HTTP_RAW_SRN`, `wrapOpaqueHttpRaw`, `StateOf`, `EnvelopeOf`, `ObjValue`, `EnvelopeValue` | Pure zero-`effect`, zero-ambient-type descriptor and phantom-brand primitives for browser bundles and pure TypeScript packages |
| `@sibylline-labs/hera/core` | Core | All `src/core/**` exports, including `HeraRateLimit` (`bucket`, `memory`, `keyed`, `refusal`), `sha256Hex`, `constantTimeEqual` | Runtime-agnostic core barrel |
| `@sibylline-labs/hera/schema` | Core | `HeraSchema`, `OrgId`, `ActorId`, `RequestId`, `Ulid`, `Srn`, `parseSrn`, `EnvName`, `ServiceName`, `KeyName`, `GcpProjectId`, `LogfireProject`, `ErrorSlug`, `mintPrefixed`, `mintUlid`, `ulidFrom`, `closedRecord`, `closedStruct`, `decode`, `decodeResult`, `decodeResultStrict` | Branded IDs and value-stripping `Schema` decoders |
| `@sibylline-labs/hera/config` | Core | `HeraConfig`, `HeraEnv`, `HeraConfigError`, `Keyring`, `secret`, `hexKey`, `keyring`, `managedVariables`, `dials`, `dialReaders` | 3-state (`Unconfigured` / `Invalid` / `Valid`) secret, hex-key, and versioned keyring readers, Logfire managed variables, and dial groups |
| `@sibylline-labs/hera/context` (`./ctx`) | Core | `HeraPublicCtx`, `HeraAuthedCtx`, `HeraTenantCtx`, `HeraCtx`, `mintRequestId` | Ambient request, auth, and tenant `Context.Service` tags; a fresh `req_<ULID>` |
| `@sibylline-labs/hera/errors` (`./error`) | Core | `HeraError`, `HERA_ERROR_CATALOG`, `HeraError.codes`, `buildProblemDetails`, `serializeProblemResponse` | Closed-catalog yieldable errors, per-service domain code registries & RFC 7807 `problem+json` serialization |
| `@sibylline-labs/hera/fn` | Core | `fn`, `enrichSpanFromHeraCtx` | Traced Effect v4 generator wrapper (`Hera.fn`) |
| `@sibylline-labs/hera/logger` | Core | `HeraLogger`, `HeraLoggerService`, `createHeraLogger`, `HeraEventLogger`, `scrubLogValue`, `scrubLogString`, `CREDENTIAL_SHAPES`, `GITLEAKS_RULES` | Structured JSON logger with typed event registries, in-place credential redaction, and fiber trace correlation |
| `@sibylline-labs/hera/http` | Core | `HeraHttp` (`request`, `requestBytes`, `graphql`, `createOnce`, `connectionPages`, `raw`, `sse`, `sseRead`, `readRefusal`, `readReply`, `readBody`, `gunzipBounded`, `bearerOrigin`), `HeraOAuth2`, `parseRetryAfter`, `toProblemResponse` | Whole-exchange timeout HTTP client, GraphQL + pagination + idempotent create, OAuth 2.0, bounded gzip/body readers, and SSE responses and readers |
| `@sibylline-labs/hera/object-store` | Core | `HeraObjectStore` (`r2S3`, `credentialsFromApiToken`), `HeraObjectStoreClient`, `HeraStoredObject` | R2 over S3 (SigV4 over WebCrypto), etags, `ifMatch`/`ifNoneMatch` conditional writes, and `customMetadata` |
| `@sibylline-labs/hera/openapi` | Core | `HeraOpenApi` (`document`), `HeraOpenApiOperation`, `HeraOpenApiSpec` | Deterministic OpenAPI 3.1.0 generation from Effect schemas |
| `@sibylline-labs/hera/authority` | Core | `HeraAuthorityVerifier`, `HeraAuthorityRefusal`, `refuseAuthority`, `HeraAuthorityCtx` | Product-neutral authority port returning branded `HeraAuthorityCtx<V>` on grant |
| `@sibylline-labs/hera/flags` | Core | `HeraFlags` (`ofrep`, `fromSource`, `contextKey`, `FALLBACK_EVENT`), `HeraFlagReader` | Per-org feature flags over Logfire OFREP with TTL cache, ETag revalidation, and fail-safe code fallbacks |
| `@sibylline-labs/hera/telemetry` | Core | `HeraTelemetry` (`make`, `fromEnv`, `run`, `scoped`, `layer`), `forkInvocation`, `currentTraceparent`, `resolveEdgeTraceContext`, `traceparentOf`, `scrubExceptionStack`, `exceptionFingerprint`, `resolveTraceContext` | Per-invocation Effect Tracer + Logger, 48/32 ring with tail promotion, OTLP/JSON export inside `waitUntil` |
| `@sibylline-labs/hera/hal` | Core | `HeraHal` (`shapeResponse`, `shapeLinks`, `decodeLinks`, `parseLinksMode`, `resolveNext`), `shapeHalResponse`, `shapeHalLinks`, `resolveHalNext`, `HalLinks`, `HalActionLink`, `LinksMode` | HAL `_links` steering contract shaped to a `LinksMode` budget |
| `@sibylline-labs/hera/server` | Server | `publicRoute`, `authedRoute`, `tenantRoute`, `router`, `prefixRouter`, `defineEntrypoint`, `HeraWebhook`, `rpcMethod`, `rpcClient`, `queueConsumer`, `queueProducer`, `defineEventProducer`, `defineEventConsumer`, `TenantDurableObject`, `KeyedDurableObject`, `SyncTx`, `HeraStateMachine` | Full Cloudflare Worker & Durable Object server barrel |
| `@sibylline-labs/hera/routes` | Server | `publicRoute`, `authedRoute`, `tenantRoute`, `router`, `prefixRouter`, `defineEntrypoint`, `matchRoutePath`, `matchPrefixRoute`, `resolveRequestId`, `HeraWebhook` | HTTP route builders, authority guard, body caps, routers, door descriptors, and HMAC/Stripe webhook verification |
| `@sibylline-labs/hera/rpc` | Server | `rpcMethod`, `rpcClient`, `HeraRpcFailOf`, `httpRpcMethod`, `httpRpcClient`, `HttpRpcRequest`, `HttpRpcReply`, `toHttpRpcRequest`, `fromHttpRpcRequest`, `toHttpRpcReply`, `fromHttpRpcReply`, `MAX_HTTP_RPC_BYTES`, `propagatingStub`, `HeraFilledStub`, `givenOptional`, `parseTraceparent`, `formatTraceparent` | Typed Worker-to-Worker RPC boundaries with `{ ok }` envelopes, opt-in retry, W3C trace propagation, and HTTP over RPC as structured-clone envelopes (no stream crosses the binding) |
| `@sibylline-labs/hera/durable-object` (`./worker`) | Server | `TenantDurableObject`, `KeyedDurableObject`, `SyncTx`, `HeraJobScheduler`, `HeraOutbox`, `HeraOperation`, `HeraDurableCache`, `HeraDurableSocket`, `AlarmDriver`, `HeraStateMachine`, `runDoor`, `runDoorSync`, `hasSqlTable`, `hasSqlTableTx` | Multi-tenant and keyed SQLite DOs, lazy migrations, transactional outbox + ordered sequences, latest-state outbox, composite alarm jobs, keyed durable operations, a SQLite cache tier, hibernating WebSockets, state machines, and plain-stub doors |
| `@sibylline-labs/hera/ambient` | Server | `HeraAmbient`, `HeraBurstWindow`, `HeraAmbientPermit`, `HeraAmbientParams`, `defineAmbientParams`, `paramsToolContracts`, `HeraAmbientConfigError`, `HeraAmbientParamError`, `AmbientConsumer`, `AmbientContextualiser`, `AmbientDecider`, `AmbientEscalator` | Durable Object burst coalescing and progressive-trust permit and closed control settings for ambient agents, plus pure pipeline types (no `cloudflare:workers` import, no optional peer) |
| `@sibylline-labs/hera/agent` | Server | `Hera.agent`, `Hera.agentTool`, `HeraModelTiers`, `HeraAgentModels`, `HeraAgentEgress`, `HeraAgentMeter` | Pi Durable agent host on `TenantDurableObject`, Schema-typed tools with crash recovery, composable capabilities and tool plans, and AI Gateway egress allowlist + meter |
| `@sibylline-labs/hera/workflow` | Server | `Hera.workflow`, `Hera.nonRetryable`, `HeraWorkflowStepError`, `isWorkflowEventType` | Cloudflare Workflows as Effects: retry by error code, 1 MiB and event-type guards |
| `@sibylline-labs/hera/agent/models` | Server | `HeraModelTiers` (`variable`, `read`, `resolve`), `HeraAgentModels`, `HeraAgentModelDial` (`make`, `variableName`), `AgentModelRefusedError` | Model tiers, the Gemini and Gemma ids behind them and the managed-variable model dials (no Pi package, no optional peer) |
| `@sibylline-labs/hera/agent/telemetry` | Server | `HeraAgentTelemetry` (`make`), `scrubAttributes`, `redactSpan`, `isContentKey` | Scrubbed GenAI OTLP/JSON export for Pi agent runs on `HeraTelemetry` (no OpenTelemetry SDK) |
| `@sibylline-labs/hera/cli` | CLI | `HeraCli`, `HeraCliCtx`, `HeraCliAuthority`, `ErisError`, `Runner`, `AtomicPairWriter`, `writeFileAtomic`, `swapDirAtomic`, `DirLock`, `forEachBounded` | Standalone CLI host adapter for `bun build --compile` and Node/Bun CLIs |
| `@sibylline-labs/hera/cli/errors`, `/cli/fs`, `/cli/process`, `/cli/runtime` | CLI | Granular CLI plane modules (`ErisError` + `scrubFreeText` + `registerTokenPrefixes`, `DirLock` + `AtomicPairWriter` + `writeFileAtomic` + `swapDirAtomic`, `Runner`, verb runtime + `program`) | Subpath imports for CLIs that do not want the full `/cli` barrel |
| `@sibylline-labs/hera/cli/manifest` | CLI | `defineVerb`, `defineArgs`, `defineGroup`, `definePlugin`, `defineExtension`, `composeProgram`, `runPure`, `helpText`, `helpJson`, `docsJson`, `completionScript` | Pure CLI manifest: single-declaration routing, strict argv, help, docs, and completion with no handler or `effect` loaded |
| `@sibylline-labs/hera/tui` | CLI | `HeraTui`, `run`, `prompt`, `select`, `confirm`, `terminalIo`, `scriptedIo`, `TuiIo` | Lazy-loaded, dependency-free guided-step TUI |
| `@sibylline-labs/hera/testing` | Testing | `HeraTest`, `runTest`, `makeTestLayer`, `makeTestRpcDouble`, `makeTestObjectStore`, `makeTestAuthority`, `makeTestRunner`, `makeTestTelemetry`, `SAMPLE_IDS` | Deterministic test runner, controllable clock, RPC doubles, and in-memory fakes |
| `@sibylline-labs/hera/testing/durable-object` | Testing | `HeraTest` (with DO members), `makeTestTenantDoHarness`, `makeTestSocketPair`, `inspectOutbox`, `inspectStateOutbox`, `triggerAlarm` | In-memory SQLite Durable Object harness |
| `@sibylline-labs/hera/testing/sql-cost` | Testing | `HeraTest` (`sqlCost`, `makeTestSqlCost`), `TestSqlCost` | SQL cost collector with no Node or workers imports, for workerd fixtures |
| `@sibylline-labs/hera/dst` | Testing | the `testing/dst` barrel under a neutral specifier: `HeraDst`, `runDst`, `shrinkDstPlan`, `simulateDst`, `makeDstRandom`, `makeDstPlan`, `DstArb`, `describeDstFault`, `defaultDstReproCommand`, `makeMemoryDoStorage` | The browser-safe specifier for a deployed page (a docs-site demo): same module, so the CI proof and the demo share one kernel. Imports no `node:*` or `private/` file |
| `@sibylline-labs/hera/testing/dst` | Testing | `HeraDst`, `runDst`, `runDstAsync`, `replayDstPlan`, `assertDstPassed`, `DstSuite`, `DoStorage`, `makeSqlDoStorage` | Deterministic simulation: seeded interleavings, injected faults and shrunk counterexamples. Runs in a browser |
| `@sibylline-labs/hera/testing/dst/obligations` | Testing | `runPrivateFieldDst`, `runCustodyDst`, `runValueConservationDst`, `runActorTurnFencingDst`, `runErrandCrashRecoveryDst`, `runPrivateFieldReport`, `runCustodyReport`, `runValueConservationReport`, `runActorTurnFencingReport`, `runErrandCrashRecoveryReport`, `DstAttestationV1`, `PRIVATE_FIELD_OBLIGATION_ID`, `CUSTODY_OBLIGATION_ID`, `VALUE_CONSERVATION_OBLIGATION_ID`, `ACTOR_TURN_FENCING_OBLIGATION_ID`, `ERRAND_CRASH_RECOVERY_OBLIGATION_ID`, `DST_OBLIGATION_SUITES`, `parseDstRegressions`, `dstRegressionSeeds` | Obligations that answer `dst-attestation@1`: private-field non-interference, custody / injection containment, value conservation, actor turn fencing and errand crash recovery, and the regression-seed corpus that runs first. Runs in a browser |
| `@sibylline-labs/hera/testing/dst/twins` | Testing | `makeCardIssuerTwin`, `makeMoneyRailTwin`, `makeMerchantCheckoutTwin`, `CardIssuerEvent`, `MoneyRailEvent`, `TwinWebhooks` | Simulated card issuer, money rail and merchant that misbehave by seed, for suites on the simulation kernel. Runs in a browser |
| `@sibylline-labs/hera/testing/agent` | Testing | `HeraAgentTest` (`script`, `toolCall`, `toolCalls`, `text`, `fail`, `meterRows`) | Scripted model at the agent egress seam (no Pi import needed in tests) |
| `@sibylline-labs/hera/testing/cloudflare-workers`, `/testing/cloudflare-workflows`, `/testing/bun-preload` | Testing | `DurableObject`, `WorkerEntrypoint`, `WorkflowEntrypoint`, `RpcTarget`, `env`; `NonRetryableError` | `cloudflare:workers` and `cloudflare:workflows` stubs for vitest and `bun test` outside workerd |

### Optional peer dependencies

`effect` is Hera's only hard dependency. `/agent`, `/agent/telemetry`, and `/testing/agent` also require `agents` and `@earendil-works/{chord,pi-ai,pi-durable,pi-schema,pi-telemetry}`, declared as optional peer dependencies: consumers of those subpaths install them at the versions pinned in `package.json`, while other consumers never download them.

### Where each subpath loads

The npm package is compiled JavaScript, so plain Node imports it with no bundler, loader or flag (CI runs Node 24), and so do tools that leave `node_modules` to Node, such as Playwright. An install pinned to a git SHA is TypeScript source with no build step: it loads in bun and in a bundler (`cf` build, esbuild, Vite), and Node refuses it (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).

| Subpath (npm install) | Plain Node | Needs |
|---|---|---|
| Every subpath not listed below | Yes | `effect` |
| `/testing/agent` | Yes | the optional peers above |
| `.`, `/server`, `/durable-object` (`/worker`), `/testing/durable-object` | No | `cloudflare:workers`: workerd, or the `/testing/cloudflare-workers` stub |
| `/agent` | No | `cloudflare:workers` and the optional peers |
| `/workflow` | No | `cloudflare:workers` and `cloudflare:workflows`: workerd, or the `/testing` stubs |

`/testing/bun-preload` imports anywhere and does something only under bun. `scripts/check-consumers.sh` holds this table to the packed tarball in CI: a subpath that fails for any other reason, or loads when it is listed as needing something, fails the job.

### Ambient types per subpath

An npm install carries declarations (`.d.ts`), read under `moduleResolution: "bundler"` or `"nodenext"`. An install pinned to a git SHA carries `.ts` source, which the consumer typechecks under its own `tsconfig` (strict, `moduleResolution: "bundler"`). Either way a subpath needs the ambient types its source touches. A source install also needs `"DOM"` in `lib` (TypeScript's default when `lib` is unset; `bun init` leaves it out) for names such as `BodyInit`, unless `@cloudflare/workers-types` is loaded. Observed with `bun check` and no ambient types loaded:

| Subpath | Ambient types it needs |
|---|---|
| `/core`, `/schema`, `/config`, `/context` (`/ctx`), `/errors` (`/error`), `/fn`, `/logger`, `/http`, `/object-store`, `/openapi`, `/authority`, `/flags`, `/telemetry`, `/routes`, `/rpc`, `/agent/models`, `/v1/descriptors` | None (pure TypeScript) |
| `.` (root barrel), `/server`, `/durable-object` (`/worker`), `/ambient`, `/workflow`, `/agent`, `/agent/telemetry`, `/v1` | `@cloudflare/workers-types` |
| `/cli`, `/cli/errors`, `/cli/fs`, `/cli/process`, `/cli/runtime` | Node types (`@types/node` or `bun-types`) |
| `/cli/manifest` | None (imports only its own siblings) |
| `/tui` | None (reaches the host only through `TuiIo`) |
| `/testing` | None (CLI and pure packages import `HeraTest` without workers-types) |
| `/dst`, `/testing/sql-cost`, `/testing/dst`, `/testing/dst/obligations`, `/testing/dst/twins`, `/testing/cloudflare-workers`, `/testing/cloudflare-workflows`, `/testing/bun-preload` | None |
| `/testing/durable-object` | `@cloudflare/workers-types` and Node types (`node:sqlite` via `node:module`) |

The server plane (`.`, `/server`, `/durable-object`) also imports `cloudflare:workers` at runtime because `TenantDurableObject` extends `DurableObject`. A Worker bundle resolves it natively; a test runner outside workerd aliases it to `/testing/cloudflare-workers` ([testing guide](guides/testing.md)). `test/consumers/{pure,worker,cli,testing,testing-do}` enforce this matrix in `bun run typecheck` for the source, and CI compiles the same fixtures against the packed declarations.
