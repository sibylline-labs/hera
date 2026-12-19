# Changelog

All notable changes to `@sibylline-labs/hera` are recorded here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While
the version is 0.x, a minor release may break the API.

## [Unreleased]

### Added

- `@sibylline-labs/hera/ambient`: `HeraAmbient.burstWindow` (event dedup, once-only claims, quiescence / window / cap coalescing, lease-and-purge payloads) and `HeraAmbient.permit` (per-scope `shadow` / `propose` / `autonomous_safe` posture with a trust override, daily budgets, once-only proposal claims, social backoff) over a Durable Object's SQLite, `HeraAmbient.params` (closed 0 to 100 control settings with org defaults, scope overrides, an untrusted ceiling, a sorted prompt block and `get_settings` / `set_setting` tool contracts), plus the `AmbientConsumer`, `AmbientContextualiser`, `AmbientDecider` and `AmbientEscalator` types ([guide](docs/guides/ambient.md)).
- `Hera.agent` reads its model from a Logfire managed variable: `variables: (env) => HeraManagedVariables`, with `modelVariable` (default `agents_<agent>_model`) over the `model` and `fallback` code defaults. Each run is pinned to the model it was accepted with, across variable changes and evictions, and `submit` answers it as `receipt.model`. `resolveModel()` and `submit({ model })` let a consumer store the choice first ([guide](docs/guides/agent.md#changing-the-model-without-a-deploy)).
- `@sibylline-labs/hera/agent/models`: `HeraAgentModelDial` and the model ids, with no Pi import, for a Worker that calls Gemini without an agent.
- `gemini-helium` and `gemini-4-neon` in the agent catalog, and any other well-formed `gemini-*` or `gemma-*` id at a standard row. `HeraAgentModels.isAllowed` checks an untrusted id, and a refused one throws `AgentModelRefusedError` (`agent_model_refused`).
- `HeraKnownAgentModelId` (every catalog id). `HeraAgentModelId` is unchanged.

### Changed

- `HeraAgentModel.id` accepts any `gemini-*` or `gemma-*` id. A banned id is now refused when the agent class is defined, instead of by the compiler.

### Fixed

- A thinking level now reaches Google for a model id with no version number. pi-ai sent such an id a token budget instead.
- A session that moves to a Gemini model no longer fails on tool calls another model wrote: turns of unsigned calls carry Google's placeholder signature, which only the fallback request did before.

## [0.2.2] - 2026-11-26

### Added

- `HeraFlags.fromSource(source, options?)` takes `{ warnWindowMs?, maxContexts? }` (`HeraFlagSourceOptions`).

- HTTP over Workers JS RPC on `@sibylline-labs/hera/rpc`: `HttpRpcRequest` / `HttpRpcReply` structured-clone envelopes, `toHttpRpcRequest` / `fromHttpRpcRequest` / `toHttpRpcReply` / `fromHttpRpcReply` (dual-read, 25 MiB default cap, `413` / `502` past it), and `Hera.httpRpcMethod` / `Hera.httpRpcClient`, so no `Request` or `Response` stream crosses a service binding (cloudflare/workerd#8674).

### Fixed

- `HeraFlags` wrote its `hera.flags.fallback` line once per cause per held answer, so concurrent cache misses that failed together wrote one line each. It now writes one line per context per cause per window (the reader's `ttlMs`). An `unconfigured` reader now writes one line per context per window instead of one per reader.
- `rpcMethod` success values keep `ArrayBuffer` and typed-array members instead of flattening them to `{}`.

### Changed

- Rewrote `README.md` around what Hera is, why it exists, and concrete use cases; moved the full subpath exports and ambient-type tables into `docs/README.md` and refreshed `docs/ARCHITECTURE.md`.

## [0.2.1] - 2026-11-24

### Added

- `hasSqlTable` and `hasSqlTableTx` helpers on `@sibylline-labs/hera/durable-object`.
- `HeraHttp.createOnce`: idempotent create under a client-chosen identifier with read-back disambiguation on failure.
- `HeraHttp.connectionPages`: paginated GraphQL connection reader with per-page hook, page cap, and missing-cursor refusal.
- Plain-stub Durable Object doors (`runDoor`, `runDoorSync`, `HeraDurableObjectBase.runDoor`/`runDoorSync`) and `propagatingStub` (`HeraFilledStub`, `givenOptional`) for tracing raw-value DO calls under the caller's W3C `traceparent`.
- Ordered outbox enqueues (`tx.enqueueOutbox({ ordered: true, ... })`) backed by a persistent per-object SQLite sequence and `HeraOutbox.seedSequenceSql`.
- `HeraConfig.dials` and `HeraConfig.dialReaders`: JSON-object Logfire managed variable groups merged over code defaults with shared per-`(base, token)` readers.
- A failed span exports the code-shaped fields of its catalogued error as `error.field.<key>` beside `error.code`.
- `.github/workflows/release.yml` for OIDC trusted publishing of `@sibylline-labs/hera` to npm with provenance, `ci.yml` `npm-pack` verification, `docs/dev/RELEASING.md`, and the `0.x` stability policy in `README.md`.

### Changed

- `package.json` declares an explicit `files` allowlist (`src`, `docs`, `rules`, `skills`, `LICENSE`, `README.md`, `CHANGELOG.md`) and `publishConfig.access: "public"`, shrinking the published tarball to runtime source, docs, rules, and skills.

## [0.2.0] - 2026-11-11

The first public release, under the MIT License.

### Changed

- **Breaking:** `Hera.getTenantStub`'s local-workerd jurisdiction fallback
  reads `HERA_LOCAL_WORKERD`. It previously read a product-specific variable
  name; set `HERA_LOCAL_WORKERD` in `.dev.vars` instead.
- **Breaking:** `normalizeServiceSlug`, and the RPC test double built on it, no
  longer strip a product-specific service-name prefix, so a prefixed service
  name keeps the prefix in its `<slug>_unavailable` error code.
- `DEFAULT_ERIS_DOCS_BASE` points at the public eris repository.
- `SAMPLE_IDS.linearIdentifier` is `ABC-123`.
- `package.json` declares `"license": "MIT"` and the public repository.
- `bun run lint` no longer runs `eris config validate`.

### Removed

- **Breaking:** product wire contracts (and their OpenAPI operation tables)
  left the package. They live in the packages of the products that own them.

## [0.1.0]

The private baseline that consumers pinned by git SHA.
