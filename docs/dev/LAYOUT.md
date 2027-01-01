# Repository Layout & Contributor Hygiene

This document defines the directory structure, module decomposition rules, and automated hygiene checks for `@sibylline-labs/hera`.

---

## Complete Directory Tree (`src/`)

```
src/
├── index.ts                                  # Root barrel (core + server + composite Hera namespace)
├── core/                                     # Plane 1: Runtime-agnostic Effect v4 & Web Standard primitives
│   ├── index.ts
│   ├── schema/
│   │   ├── index.ts                          # HeraSchema namespace + re-exports
│   │   ├── brand/
│   │   │   ├── factory.ts                    # brandedId() nominal brand constructor
│   │   │   └── ids.ts                        # OrgId, ActorId, RequestId, Ulid, KeyHash, YakId, ClusterId, etc.
│   │   ├── decode/
│   │   │   ├── ast-describer.ts              # Expected-type AST description helpers
│   │   │   ├── decoders.ts                   # decode, decodeResult, decodeSync, encodeSync, *Strict twins
│   │   │   ├── error.ts                      # HeraSchemaError & HeraSchemaIssue
│   │   │   └── issue-formatter.ts            # Value-stripping issue formatter (never echoes raw input)
│   │   ├── eris/
│   │   │   ├── index.ts
│   │   │   ├── primitives.ts                 # ServiceName, EnvName, KeyName, GcpProjectId, LogfireProject, ErrorSlug
│   │   │   └── srn.ts                        # Srn schema & parseSrn() (runtime names, srn:sibylline:...; not the /v1 graph grammar)
│   │   ├── closed-struct.ts                  # HeraSchema.closedStruct(): refuses undeclared keys on one struct
│   │   ├── open-struct.ts                    # HeraSchema.openStruct(): keeps undeclared keys on one struct
│   │   └── json-schema/
│   │       ├── pattern-guard.ts              # assertExportablePatterns(): refuses isPattern flags Effect drops on export
│   │       └── wire-ast.ts                   # wireSchema() / wireAst(): wire-side Undefined → absent-or-T before JSON Schema export
│   ├── config/
│   │   ├── index.ts                          # HeraConfig namespace + re-exports
│   │   ├── types.ts                          # HeraConfigValue<T> 3-state union, HeraEnv, HeraConfigError
│   │   ├── env-reader.ts                     # stripTrailingNewline, isUnconfigured, isInvalid, isValid, unwrap, match, layer
│   │   ├── secret.ts                         # HeraConfig.secret() Redacted reader
│   │   ├── hex-key.ts                        # HeraConfig.hexKey() 32-byte hex key reader
│   │   ├── keyring.ts                        # Keyring (versioned v<N>:<hex> keys) & HeraConfig.keyring()
│   │   ├── last-good.ts                      # The managed-variable and flag readers' cache: staleIfErrorMs, off by default
│   │   ├── managed-variables.ts              # HeraConfig.managedVariables(): a Logfire managed variable with a code fallback
│   │   ├── dials.ts                          # HeraConfig.dials() / dialReaders(): a JSON-object variable merged over code defaults
│   │   ├── positive-int.ts                   # HeraConfig.positiveInt() / positiveSecondsMs(): a whole-number env value or its default
│   │   └── primitives.ts                     # Declarative config descriptors
│   ├── errors/
│   │   ├── index.ts
│   │   ├── catalog.ts                        # HERA_ERROR_CATALOG, HeraErrorStatus, status/message resolvers
│   │   ├── types.ts                          # HeraErrorShape, HeraProblemDetails, HeraErrorDefineOptions
│   │   ├── field-rules.ts                    # which field names are secret, the markers that replace a value, setOwn()
│   │   ├── mask-nested.ts                    # FieldGraph: the linear, stack-safe walk that masks what `fields` reach
│   │   ├── sanitizers.ts                     # sanitizeErrorFields(): secret-name masking at every depth
│   │   ├── problem-body.ts                   # stringifyProblem(): the problem+json writer, masking as it writes
│   │   ├── problem-details.ts                # buildProblemDetails() & serializeProblemResponse()
│   │   ├── in-process.ts                     # keepInProcess(): a class whose named fields read on the instance and are not own properties
│   │   ├── converters.ts                     # defineHeraErrorClass(), normalizeToHeraError(), schema/config adapters
│   │   └── hera-error.ts                     # HeraError class & status factories
│   ├── logger/
│   │   ├── index.ts
│   │   ├── types.ts                          # HeraLogLevel, HeraLogEntry, HeraLogger interface
│   │   ├── shapes.ts                         # Credential-shaped runs (sib_, lin_, Bearer, 64-hex) redacted in place
│   │   ├── redaction.ts                      # Recursive secret & sensitive-key redaction helpers
│   │   ├── emit.ts                           # Never-throw line writer shared by both logger kinds
│   │   ├── serializer.ts                     # Fiber ambient (clock, span, annotations) -> emit
│   │   ├── event-logger.ts                   # HeraEventLogger<E>: typed event registry + sync twin
│   │   └── logger.ts                         # createHeraLogger() overloads & HeraLoggerService tag
│   ├── context/
│   │   ├── index.ts
│   │   ├── types.ts                          # HeraPublicCtxShape, HeraAuthedCtxShape, HeraTenantCtxShape
│   │   ├── headers.ts                        # Context shape builders & logger binding helpers
│   │   └── context.ts                        # HeraPublicCtx, HeraAuthedCtx, HeraTenantCtx, HeraCtx Service tags
│   ├── fn/
│   │   ├── index.ts
│   │   ├── callback-result.ts                # Classify and lift a callback's answer (Effect | promise, Workers RPC included | value)
│   │   ├── span-enricher.ts                  # enrichSpanFromHeraCtx() automatic span attribute binding
│   │   └── fn.ts                             # Hera.fn("Service.op") generator & .method() wrapper
│   ├── cache/                                # HeraCache
│   │   ├── index.ts                          # HeraCache namespace
│   │   ├── types.ts                          # HeraCacheOptions / Instance / Store, stale serves, the refresh scheduler
│   │   ├── windows.ts                        # Option checks and the ages at which a success may be answered
│   │   └── cache.ts                          # makeHeraCache: settled answers only, TTL, stale windows, LRU cap, store
│   ├── authority/                            # HeraAuthorityVerifier port, HeraVerifiedOrg
│   │   ├── index.ts                          # barrel (never exports grantAuthorityCtx or grantVerifiedOrg)
│   │   ├── types.ts                          # HeraAuthorityRequest, HeraAuthorityGrant, HeraAuthorityRefusal, HeraAuthorityVerifier
│   │   ├── ctx.ts                            # branded HeraAuthorityCtx<V>, grantAuthorityCtx (boundary-internal)
│   │   └── verified-org.ts                   # HeraVerifiedOrg: private-field proof of an org, grantVerifiedOrg (boundary-internal)
│   ├── flags/                                # HeraFlags
│   │   ├── index.ts                          # HeraFlags namespace
│   │   ├── types.ts                          # HeraFlagContext, HeraFlagReason, HeraFlagSnapshot, HeraFlagReader, HeraOfrepOptions
│   │   ├── ofrep-wire.ts                     # OFREP bulk wire: contextKey, requestBody (org_id default), decodeBulk
│   │   ├── ofrep.ts                          # HeraFlags.ofrep: per-context HeraCache + ETag revalidation over HeraHttp.request
│   │   └── reader.ts                         # HeraFlags.fromSource: fallback, schema decode, one warn per context and cause per window
│   ├── object-store/                         # HeraObjectStore
│   │   ├── index.ts                          # HeraObjectStore namespace
│   │   ├── types.ts                          # HeraObjectStoreClient, HeraStoredObject, get/head/list results
│   │   ├── r2-s3.ts                          # HeraObjectStore.r2S3: R2 over the S3 endpoint, on HeraHttp.requestBytes
│   │   ├── credentials.ts                    # credentialsFromApiToken (token id + SHA-256 of the token)
│   │   ├── sigv4.ts                          # signSigV4 (an Effect) over crypto/hera-crypto.ts
│   │   ├── s3-xml.ts                         # ListObjectsV2 and <Error><Code> parsers
│   │   ├── metadata.ts                       # key / customMetadata checks, x-amz-meta-* mapping, etag quoting
│   │   └── errors.ts                         # upstream failures → precondition_failed / rate_limited / upstream_error
│   ├── jws/                                  # HeraJws, HeraOidc
│   │   ├── index.ts                          # HeraJws and HeraOidc namespaces
│   │   ├── types.ts                          # HeraJwsSigner, HeraJwsSignInput, HeraJwks, HeraJwsPublicJwk, HeraJwtSigner, HeraJwtSignerOptions, HeraJwtClaims
│   │   ├── signer.ts                         # HeraJws.signer: keyring status → kid, jwks, sign
│   │   ├── jwt-signer.ts                     # HeraJws.rs256JwtSigner: PEM secret status → iat / exp / iss, sign
│   │   ├── es256.ts                          # A door to effect/jose: P-256 PKCS#8 import, public JWK, compact ES256 signer
│   │   ├── rs256.ts                          # A door to effect/jose: RSA PEM (PKCS#1 / PKCS#8) import, compact RS256 JWT signer
│   │   ├── oidc.ts                           # A door to effect/jose: HeraOidc.checkJwt, KeySet
│   │   ├── oidc-key-sets.ts                  # HeraOidc.makeKeySets: held key sets, one lookup per window for an unknown kid
│   │   └── oidc-types.ts                     # HeraOidcRules, HeraOidcVerified, HeraOidcKeySets
│   ├── crypto/                               # Token hashing, compare and message HMAC, exported from the root and /core
│   │   ├── index.ts                          # barrel: HeraMac, HeraMacKey, sha256Hex, constantTimeEqual
│   │   ├── hera-crypto.ts                    # The door to effect/crypto (internal): SHA-256, HMAC chain, HMAC verify, sealed()
│   │   ├── mac-key.ts                        # HeraMacKey, macKeys (internal): a secret or Keyring as HMAC key bytes, shared with HeraWebhook
│   │   ├── message-mac.ts                    # HeraMac.sign / HeraMac.verify: an HMAC over a message as a base64url token
│   │   ├── random-id.ts                      # randomHexId (internal): a non-zero random trace or span id
│   │   └── token-hash.ts                     # sha256Hex, constantTimeEqual
│   ├── openapi/                              # HeraOpenApi
│   │   ├── index.ts                          # HeraOpenApi namespace
│   │   ├── types.ts                          # HeraOpenApiOperation, HeraOpenApiSpec, HeraOpenApiDocument
│   │   ├── components.ts                     # Effect schema → OpenAPI JSON Schema; one components.schemas pool, conflicting names throw
│   │   └── document.ts                       # HeraOpenApi.document(): paths, parameters, request bodies, responses
│   ├── hal/                                  # HeraHal: HAL `_links` steering, LinksMode shaping
│   │   ├── index.ts                          # HeraHal namespace, decodeHalLinks
│   │   ├── schema.ts                         # link and `_links` schemas, LinksMode
│   │   ├── mode.ts                           # X-Links-Mode parsing
│   │   ├── shape.ts                          # shapeHalLinks, shapeHalResponse
│   │   └── resolve.ts                        # resolveHalNext: a chooser picks `next` by candidate key, static fallback
│   ├── decision/                             # Hera.decision
│   │   ├── index.ts                          # barrel: client, question and answer types, limits
│   │   ├── schema.ts                         # question schemas and bounds, typed answers, fail-open reasons
│   │   ├── wire.ts                           # scrubbed request body, reply read against its questions
│   │   └── client.ts                         # Hera.decision(options).ask: one POST, one deadline, no error channel
│   ├── v1/                                   # @sibylline-labs/hera/v1/descriptors (pure, zero runtime effect)
│   │   ├── index.ts                          # Pure v1 descriptor barrel
│   │   ├── srn.ts                            # Flat 8-scheme v1 SRNs (`srn:wire:`, `OPAQUE_HTTP_RAW_SRN`), parseSrnV1, parseObjSrn, formatObjStateSrn
│   │   ├── srn-helpers.ts                    # serviceSlugFromSrn, queue/cron/public-web predicates, SRN constructors
│   │   ├── types.ts                          # Closed v1 vocabularies, TrustAnchorExpr, EnvelopeRefusal, phantom brands, QueueWireMessage
│   │   ├── object.ts                         # defineObject(), StateOf, entry-only .wrap(), terminal/independent states
│   │   ├── envelope.ts                       # defineEnvelope() (`srn:wire:` + refusals), EnvelopeOf, WireRef
│   │   ├── boundary-types.ts                 # Compile-time ValidateBoundaryCalls (uniform envelope & parameter state checks)
│   │   └── descriptors.ts                    # Zero-overhead (d) => d identity helpers: defineTransition, defineDoor, defineClient
│   └── http/
│       ├── index.ts
│       ├── errors.ts                         # HeraHttpError & RateLimitedError
│       ├── retry-after.ts                    # parseRetryAfter() (delta-seconds & HTTP-date)
│       ├── exchange-parts.ts                 # Redirect mapping, refused-reply errors and teardown shared by exchange and stream (internal)
│       ├── stream.ts                         # HeraHttp.stream(): the live Response, header and idle deadlines apart
│       ├── stream-body.ts                    # liveBody(): the body pass-through that holds the idle deadline (internal)
│       ├── body-reader.ts                    # readTextBounded() streaming reader with byte ceiling
│       ├── gunzip.ts                         # gunzipBounded() / gunzipBase64Bounded(): gzip decode cut at a byte limit
│       ├── request-body.ts                   # readBody(): the capped request-body reader (routes + handlers)
│       ├── problem-response.ts               # toProblemResponse() helper
│       ├── refusal-read.ts                   # HeraHttp.readRefusal() / readReply(): a Response back into its refusal or decoded value
│       ├── raw.ts                            # HeraHttp.raw(): a route success as the bare JSON value
│       ├── sse-read.ts                       # HeraHttp.sseRead(): bounded text/event-stream body reader, HeraSseReadError
│       ├── graphql-errors.ts                 # extractGraphqlErrors() bounded errors[] reader
│       ├── graphql-body-errors.ts            # graphqlErrorsInBody(): errors[] from a non-2xx body (internal)
│       ├── graphql.ts                        # HeraHttp.graphql (errors[] → GraphqlError, data decode)
│       ├── client.ts                         # HeraHttp.request / get / post / put / patch / delete / graphql
│       └── oauth2/
│           ├── index.ts                      # HeraOAuth2 namespace
│           ├── errors.ts                     # HeraOAuth2Error (invalid_grant / invalid_client / upstream)
│           ├── token-pair.ts                 # HeraOAuth2TokenPair, OAuth code & token-pair parsers
│           └── client.ts                     # HeraOAuth2.client: exchangeCode / refresh / revoke
├── server/                                   # Plane 2: Cloudflare Worker & Durable Object plane
│   ├── index.ts
│   ├── agent/
│   │   ├── index.ts                          # @sibylline-labs/hera/agent: Hera (fn, agent, agentTool), HeraModelTiers, HeraAgentModels, HeraAgentModelDial, HeraAgentEgress, errors
│   │   ├── errors.ts                         # agent_tool_input_invalid, agent_model_refused, agent_egress_host_denied, agent_egress_unconfigured
│   │   ├── models/                           # @sibylline-labs/hera/agent/models (no Pi import): tiers (HeraModelTiers: the tier table, efforts), model-id (ids, levels, checks), dial (HeraAgentModelDial); catalog (the pi-ai rows, agent plane only)
│   │   ├── egress/                           # config (gateway route, headers), allowlist, provider-chunk, metered-streams, thinking (level on the wire), sign-history (unsigned tool calls), meter, egress
│   │   ├── capability/                       # types (HeraAgentCapability, prompt chunks, tool plans), compose (folds capabilities into tools, slots and planners)
│   │   ├── tool/                             # agent-tool (Hera.agentTool, branded HeraAgentTool), registration (the only Pi ToolRegistration builder)
│   │   ├── host/                             # agent-host (Hera.agent), agent-object (HeraAgentObject, the class it binds), types, build-harness (registry, hooks and models of one open), sealed-harness, run-models (_hera_agent_run_models), run-scope (puts a submission under the run it starts), prompt-chunks (_hera_agent_prompt_chunks), plan-ledger (_hera_agent_tool_plans), tool-gate (beforeTool), after-tool (recover, cancelled waits), operation-resolver, lifecycle-driver (LifecycleAlarmDriver, hera:composite)
│   │   └── telemetry/                        # @sibylline-labs/hera/agent/telemetry (not in the root barrel): types, span, content-keys, scrub-span, genai-filter, otlp, pipeline, genai-map, carrier, pi-adapter, agent-telemetry
│   ├── workflow/
│   │   ├── index.ts                          # @sibylline-labs/hera/workflow (not in the root barrel): Hera (fn, workflow, nonRetryable)
│   │   ├── workflow.ts                       # the WorkflowEntrypoint class: trigger decode, HeraCtx, how a run ends
│   │   ├── step.ts                           # do, sleep, sleepUntil, waitForEvent over the platform's step
│   │   ├── attempt.ts                        # one attempt or rollback; the only importer of cloudflare:workflows
│   │   ├── errors.ts                         # nonRetryable, HeraWorkflowStepError, how a code crosses the platform
│   │   ├── limits.ts                         # the 1 MiB estimate, plain-data check and event-type grammar
│   │   └── types.ts
│   ├── ambient/
│   │   ├── index.ts                          # @sibylline-labs/hera/ambient: HeraAmbient, HeraBurstWindow, HeraAmbientPermit, HeraAmbientParams
│   │   ├── contracts.ts                      # AmbientConsumer / Contextualiser / Decider / Escalator (types only)
│   │   ├── options.ts                        # HeraAmbientConfigError & option checks
│   │   ├── types.ts                          # HeraAmbientTx, HeraAmbientReader
│   │   ├── burst-window/                     # define, schema (DDL), stage (dedup, claim, flushTime, buffer), drain (claimDue, settle, purge), types
│   │   ├── params/                           # define, specs (checks, bounds, formatPromptBlock), store (SQL, resolution), tool-contracts, errors, types
│   │   └── permit/                           # define, schema (DDL, post state machine), calibrate (pure), scopes (posture, feedback), posts (reserve, expire), proposals (claim, settle), types
│   ├── edge/
│   │   ├── index.ts                          # @sibylline-labs/hera/edge (not in the root barrel)
│   │   ├── app-origin.ts                     # AppOrigin: an origin as a browser sends it
│   │   ├── exact-origin-cors.ts              # exactOriginCors, registeredOrigin, withCors
│   │   └── origin-free-edge-cache.ts         # readThrough over caches.default
│   ├── oauth/
│   │   ├── index.ts                          # @sibylline-labs/hera/oauth (not in the root barrel): ClientRegistry, OAuthGrants
│   │   ├── answer.ts                         # Builds each RPC method: object kind, input decode, one line per failure
│   │   ├── codes.ts                          # ClientAccessCodes
│   │   ├── inputs.ts                         # Ids, hashes and the key codec both objects share
│   │   ├── stubs.ts                          # Typed clients, pinned to the consumer's jurisdiction
│   │   ├── grants/                           # index (configure, user, client), object (the RPC methods), inputs, options, schema (DDL), statements (SQL)
│   │   └── registry/                         # index (configure, client), object (the RPC methods), app (what they do), lifecycle (state machine), rows (reads and lifecycle writes), contact (one-time codes), quota, settle (jobs), standing (originStanding), options, schema (DDL)
│   ├── durable-object/
│   │   ├── index.ts
│   │   ├── types.ts                          # HeraMigration, HeraOutboxRecord, HeraSyncTx, SyncEffect
│   │   ├── naming.ts                         # orgDoName, parseOrgDoName, getTenantStub, requireTenantDoOrgId
│   │   ├── run-naming.ts                     # orgRunDoName, parseOrgRunDoName, getTenantRunStub, isRunKey
│   │   ├── base-do.ts                        # HeraDurableObjectBase: migrations, db, outbox, jobs, composite alarm
│   │   ├── keyed-do.ts                       # KeyedDurableObject (non-tenant, key codec)
│   │   ├── key-codec.ts                      # HeraKeyCodec, DurableObjectKeyError, decodeDurableObjectKey: a plain key, Option or Result
│   │   ├── door-storage.ts                   # HeraDoorStorage, storageCreation: non-creating doors, first writes only in creating doors
│   │   ├── jobs/
│   │   │   ├── types.ts                      # HeraJobScheduler, HeraJobRegistry, HeraJobKeyRow, HeraJobError
│   │   │   ├── store.ts                      # _hera_jobs and _hera_job_keys DDL & row queries (lease, earliest-wins upsert)
│   │   │   ├── cron.ts                       # effect/Cron parse & next tick (UTC)
│   │   │   ├── scheduler.ts                  # this.jobs writes & reads
│   │   │   └── runner.ts                     # The due-jobs pass & runNow: lease, run, settle or back off
│   │   ├── migrations/
│   │   │   ├── runner.ts                     # Monotonic SQLite migration runner under blockConcurrencyWhile
│   │   │   └── wake-failure.ts               # The line and the caller-safe error of a migration that fails on wake
│   │   ├── cache/
│   │   │   ├── index.ts                      # HeraDurableCache namespace
│   │   │   ├── durable-cache.ts              # _hera_cache: lazy table, schema codec, expiry and row cap
│   │   │   └── tiered.ts                     # HeraCache over the SQLite tier, hera.cache.store_failed
│   │   ├── socket/
│   │   │   ├── index.ts                      # HeraDurableSocket namespace
│   │   │   ├── types.ts                      # Options, instances, HeraDurableSocketError
│   │   │   ├── durable-socket.ts             # makeHeraDurableSocket: accept, sends, closes, the three event bodies
│   │   │   ├── inbound.ts                    # Size, kind and schema checks of one frame
│   │   │   ├── replay-log.ts                 # _hera_socket_events: append and trim, the resume window
│   │   │   ├── platform.ts                   # close and send calls that cannot throw
│   │   │   └── log.ts                        # hera.socket.* lines
│   │   ├── operations/
│   │   │   ├── index.ts                      # HeraOperation.define and the public types
│   │   │   ├── types.ts                      # HeraOperationDefinition / Context / Result, HeraOperations, the three errors
│   │   │   ├── schema.ts                     # _hera_operations, its memos, input chunks and generation odometer DDL; added columns; defaults
│   │   │   ├── canonical-json.ts             # Key-sorted JSON a repeated enqueue is compared by
│   │   │   ├── codec.ts                      # Values to and from stored JSON through a schema, value-stripped errors
│   │   │   ├── store.ts                      # Rows: insert, due batch, claim, fenced settlement
│   │   │   ├── input.ts                      # A payload inline below 2 KiB, else its digest and chunks
│   │   │   ├── sha256.ts                     # Synchronous SHA-256, for a digest inside a transaction
│   │   │   ├── retention.ts                  # retentionMs expiry; deletes a row with its steps and input
│   │   │   ├── renewal.ts                    # Fresh budget and generation when deployVersion changes
│   │   │   ├── memo.ts                       # ctx.memoize: fenced step values
│   │   │   ├── attempt.ts                    # One attempt: claim, timeout, settle, log lines
│   │   │   └── operations.ts                 # The facade base-do.ts holds: enqueue, result, purge, the due pass
│   │   ├── run-due.ts                        # Bounded loop over a pass's due jobs or operations
│   │   ├── outbox/
│   │   │   ├── schema.ts                     # Outbox DDL & exponential backoff calculator
│   │   │   ├── sequence.ts                   # _hera_outbox_seq: the ordered enqueue's per-object sequence and its seed
│   │   │   ├── store.ts                      # SQLite outbox enqueue, claim, ack, and dead-letter queries
│   │   │   ├── state-types.ts                # HeraStateOutboxInput / Record / Options: the latest-state outbox's public types
│   │   │   ├── state-schema.ts               # _hera_state_outbox and its version odometer DDL
│   │   │   ├── state-store.ts                # tx.stageState upsert, due batch, version-fenced ack and backoff
│   │   │   ├── state-drainer.ts              # One latest-state delivery pass and its log lines
│   │   │   ├── state-outbox.ts               # The facade base-do.ts holds: stage, pending, drain, deliver
│   │   │   ├── alarm-slot.ts                 # Composite alarm slot: clamp, sync, wake re-arm, domain schedule
│   │   │   ├── alarm-runner.ts               # One pass per instance: handoff to a later wake, joins, early passes
│   │   │   ├── alarm-floor.ts                # AlarmDriver under alarmMinDelayMs: coalesced arms, the early timer
│   │   │   ├── composite-alarm.ts            # One alarm pass: drain both outboxes, domain hook, due jobs and operations, earliest-wins re-arm
│   │   │   ├── queue-sink.ts                 # HeraOutbox.queueSink: encode, chunked sendBatch, oversize reject
│   │   │   ├── send-chunks.ts                # Queue limits, UTF-8 sizing, pure sendBatch chunk planner
│   │   │   └── drainer.ts                    # Outbox due-prefix drainer & default queue sink
│   │   ├── sql/
│   │   │   ├── ensure-columns.ts             # Adds the missing columns of a table created earlier
│   │   │   ├── sql-cost.ts                   # SQL cost meter and meteredSql: raw storage.sql, sampled per statement
│   │   │   ├── storage-adapter.ts            # Cloudflare SqlStorage cursor normalizer
│   │   │   └── sync-tx.ts                    # SyncTx synchronous transaction token & async-yield guard
│   │   └── tenant-do.ts                      # TenantDurableObject (OrgId key, tenant ctx)
│   ├── queue/
│   │   ├── index.ts
│   │   ├── consumer.ts                       # queueConsumer(): decode, HeraCtx + span, settle once, `.flow` on the handler
│   │   ├── units.ts                          # settle: "message" | "group": run, settle and log each unit by itself
│   │   ├── plan-units.ts                     # Splits a batch into units: decode, groupBy, onInvalid
│   │   ├── unit-types.ts                     # Specs, group and settleable-batch types of the unit modes
│   │   ├── invocation.ts                     # What both modes share: telemetry, producer links, request id, log write
│   │   ├── flow.ts                           # defineEventProducer / defineEventConsumer descriptors, queueProducer typed send
│   │   └── ...                               # decode, settle, trace-envelope, types
│   ├── routes/
│   │   ├── index.ts
│   │   ├── types.ts                          # HeraPublicRouteSpec, HeraAuthedRouteSpec, HeraRoute
│   │   ├── headers.ts                        # Method check, path param extraction, scope & tenant auth validation
│   │   ├── router.ts                         # router(): method + path dispatch, 404/405 problem+json, optional `door`
│   │   ├── prefix-router.ts                  # prefixRouter(): longest-prefix gateway rows, per-method access, optional `door`
│   │   ├── bff-passthrough.ts                # bffPassthrough(): a portal's send / forward over a service binding, reply unchanged, 503 when it fails
│   │   ├── door.ts                           # defineEntrypoint(): legacy door descriptor, read by Pragma 0.x only (HeraDoor)
│   │   ├── path-match.ts                     # matchRoutePath (`:param` and `{param}` segments), joinRoutePath, isUnderPrefix
│   │   ├── body.ts                           # Request params/query/headers/JSON body decoding
│   │   ├── response.ts                       # Exit-to-Response boundary converter & 503 defect handler
│   │   ├── defect.ts                         # extractSafeDefectName() & isCataloguedError(), total on any thrown value
│   │   ├── public-route.ts                   # publicRoute() boundary & capability gate
│   │   ├── authed-route.ts                   # authedRoute() & tenantRoute() boundaries & capability gates
│   │   ├── authority.ts                      # authorizeRoute(): authority-guarded route spec, verifier call, refusal → 403, fixed defect
│   │   ├── authority-redact.ts               # exact-credential then shape redaction of verifier text and fields (cycle-safe walk)
│   │   └── webhook/
│   │       ├── index.ts                      # HeraWebhook namespace (verifyHmac, stripe, refusalReason)
│   │       ├── types.ts                      # HeraWebhookOptions (parse), secret/timestamp unions (header, read, signed), HeraWebhookRefusal
│   │       ├── signature.ts                  # Signature decode (exact digest length), key set, timestamp parse/tolerance
│   │       ├── candidates.ts                 # decodeCandidates(): the decoded signature set of a parsed header, capped at 8
│   │       ├── stripe.ts                     # HeraWebhook.stripe preset: Stripe-Signature parse, `${t}.${body}` payload
│   │       └── verify-hmac.ts                # verifyHmac(): body cap, constant-time verify over every key x candidate, fixed 401
│   ├── rpc/
│   │   ├── index.ts
│   │   ├── types.ts                          # HeraRpcMethodSpec, HeraRpcResult, HeraRpcClientOptions
│   │   ├── fail-of.ts                        # HeraRpcFailOf: the failure arm derived from a handler's declared errors (types only)
│   │   ├── plain-value.ts                    # toPlainValue(): cycle- & secret-safe Structured-Clone normalizer
│   │   ├── envelope.ts                       # RPC wire envelope helpers & serviceUnavailableCode()
│   │   ├── method.ts                         # rpcMethod() server boundary
│   │   ├── ctx-layer.ts                      # rpcCtxLayer(): a call's ctx (RPC and routes), logging through an outer layer's logger
│   │   ├── client.ts                         # rpcClient() caller: error hydration & 503 transport mapping
│   │   └── retry.ts                          # isRetryableTransportError, opt-in retry loop, backoff, attempt timeout
│   ├── service/                              # Hera.createWorker over a Pragma 2.0 defineService spec
│   │   ├── index.ts
│   │   ├── types.ts                          # HeraServiceSpec mirror; door, client and Durable Object types derived from it
│   │   ├── errors.ts                         # DurableObjectNotOwnedError, DurableObjectUnavailableError
│   │   ├── tenant-do.ts                      # ctx.tenantDo(): ownership and tenant checks over getTenantStub
│   │   ├── door-methods.ts                   # a door's map of named handlers: its types, construction check and lookup
│   │   ├── durable-object-clients.ts         # durableObjectClients: declared clients left to an owned Durable Object
│   │   ├── verified-org.ts                   # verifiedOrg(): a verifier that answers the HeraVerifiedOrg dispatch takes
│   │   └── create-worker.ts                  # createWorker(): key checks, lazy client bag, dispatch, 404 fetch
│   └── v1/                                   # @sibylline-labs/hera/v1 (Worker runtime wrappers + pure descriptor re-exports)
│       ├── index.ts                          # HeraV1 namespace + core/v1 + server/v1 re-exports
│       ├── freeze.ts                         # Server-side descriptor validation and deep freeze helpers
│       ├── verifier.ts                       # verifier(): anchored Effect transition minting branded ObjValue, fail-closed 503 defects
│       ├── door-router.ts                    # doorRouter(): binds DoorSpec + Hera.router + exposure-derived trace default
│       ├── queue-door.ts                     # queueDoor(): QueueWireMessage `srn:wire:` + accepts validation + Effect settlement
│       ├── bff-response.ts                   # BffResult, refusalOf (RFC 7807 problem+json), decodeBffResponse
│       ├── bff-headers.ts                    # BFF cookie/origin/IP/trace/baggage header forwarding
│       ├── bff-client.ts                     # Cast-free bffClient (curried phantom, single-call per-call Env, and runtime envelope forms)
│       ├── rpc-boundary.ts                   # rpcBoundary(): Hera.rpcClient wrapped with frozen ClientSpec
│       └── queue-client.ts                   # queueClient(): typed QueueWireMessage producer with compile-time & runtime ObjSrn checks
├── cli/                                      # Plane 3: Runtime-neutral CLI plane (@sibylline-labs/hera/cli)
│   ├── index.ts
│   ├── hera-cli.ts                           # HeraCli composite namespace
│   ├── errors/
│   │   ├── index.ts
│   │   ├── scrubber.ts                       # scrubFreeText() credential/token scrubber
│   │   ├── scrub-rules.ts                    # REDACTION_CLASSES and the ordered scrub rule table
│   │   ├── scrub-names.ts                    # Names that are also words (auth, session, seed, cookie), run after the table
│   │   ├── token-prefixes.ts                 # registerTokenPrefixes(): add-only consumer token shapes
│   │   ├── eris-error.ts                     # ErisError class & exit code factories (1, 2, 3, 124)
│   │   └── failure-block.ts                  # renderFailureBlock() (ERROR / slug / fix / docs) & resolveErisHome()
│   ├── manifest/                             # @sibylline-labs/hera/cli/manifest: pure, siblings-only (hera-cli-manifest-pure)
│   │   ├── index.ts
│   │   ├── types.ts                          # Verb/group/plugin/extension specs, HeraCliArgsOf, eris-help/1 shapes
│   │   ├── flag.ts                           # flag.boolean/string/number, operand.required/optional/rest
│   │   ├── define.ts                         # defineVerb, defineArgs, defineGroup, definePlugin, defineExtension, hookPoint
│   │   ├── compose.ts                        # composeProgram(): path table, extension merge, HeraCliManifestError
│   │   ├── words.ts                          # Completion word & domain-helper checks
│   │   ├── tokenize.ts                       # Strict argv grammar → raw args or a slugged refusal
│   │   ├── route.ts                          # Global --output/--json pre-pass & command routing
│   │   ├── help.ts                           # Prose help, eris-help/1 help-json, docs
│   │   ├── completion.ts                     # Deterministic bash/zsh completion script
│   │   └── run-pure.ts                       # runPure(): answers help, version, completion, docs without a handler
│   ├── pool/                                 # @sibylline-labs/hera/cli/pool: no package imports, for a CLI's start-up path
│   │   ├── index.ts
│   │   ├── limits.ts                         # resolveConcurrency(), resolveDeadlineMs() & their defaults, shared by both pools
│   │   └── run-pool.ts                       # runPool(): bounded pool over Promise workers
│   ├── runtime/
│   │   ├── index.ts
│   │   ├── verb.ts                           # HeraCli.verb() overloads (plain / authority-guarded)
│   │   ├── cli-ctx.ts                        # HeraCliCtx Service & ctx shape builders
│   │   ├── authority.ts                      # authorize(): credential read, verifier call, refusal → ErisError
│   │   ├── usage.ts                          # deriveUsageSlug() & summarizeSchemaIssues()
│   │   ├── args-schema.ts                    # Schema derived from a composed verb's flags & operands
│   │   ├── handler.ts                        # HeraCli.handler, HeraCli.extensionHooks (lazy-loaded halves)
│   │   ├── hooks.ts                          # HeraCliHooks service, HeraCli.hook, HeraCli.on
│   │   ├── program.ts                        # HeraCli.program / runProgram: runPure, load, decode, run under verb()
│   │   └── pool.ts                           # forEachBounded(): bounded pool over Effects
│   ├── process/
│   │   ├── index.ts
│   │   ├── types.ts                          # RunSpec, RunResult, RunnerShape; the detached & interactive specs and results
│   │   ├── process-events.ts                 # Typed process exit & POSIX signal listener helpers
│   │   ├── process-group.ts                  # POSIX process-group + ps tree supervision & live-child signal forwarding
│   │   ├── spawn.ts                          # executeChildProcess, buildChildEnv & post-SIGKILL reap polling
│   │   ├── exit-status.ts                    # exitStatus: a close event as an exit code, or 128 + n and the signal
│   │   ├── detached.ts                       # startDetachedChild: own process group, no stdio, never torn down
│   │   ├── interactive.ts                    # executeInteractiveChild: inherited stdio, signal hand-off, optional own group
│   │   ├── terminal.ts                       # captureTerminal: save and restore modes & foreground group
│   │   └── runner.ts                         # Runner service, psSnapshot / psSnapshotWithPgids, subtree & signalTree
│   ├── fs/
│   │   ├── index.ts
│   │   ├── pair-types.ts                     # PairStep, PairOptions, PairResult, PairStage
│   │   ├── pair-signals.ts                   # Stage removal on SIGINT/SIGQUIT/SIGTERM/SIGHUP
│   │   ├── pair-commit.ts                    # Stage writes, prev/ snapshot, rename set + rollback
│   │   ├── atomic-pair-writer.ts             # AtomicPairWriter: stagePair, writePair, writePairEffect
│   │   ├── write-file-atomic.ts              # writeFileAtomic: one-file temp + rename
│   │   ├── swap-dir-atomic.ts                # swapDirAtomic: stage, verify and swap a whole directory
│   │   ├── swap-dir-tree.ts                  # Its entry names, crash recovery, rename block + rollback, prune
│   │   ├── lock-helpers.ts                   # PID liveness, lock snapshots (inode + pid) & identity-checked removal
│   │   ├── break-mutex.ts                    # `<lock>.break` mutex every lock removal runs under
│   │   └── dir-lock.ts                       # DirLock stale-PID-aware directory lock
│   ├── hal/                                  # HeraCli.hal: --json `_links` shaping, typed next-action resolver
│   └── tui/                                  # @sibylline-labs/hera/tui: lazy, dependency-free, vendored into public eris
│       ├── index.ts                          # HeraTui namespace & barrel
│       ├── types.ts                          # TuiIo port, step types, TuiAnswers<Steps>
│       ├── steps.ts                          # prompt(), select(), confirm() & askStep()
│       ├── flow.ts                           # run(): asks steps in order, `when` skips, EOF cancels
│       └── io.ts                             # lineReader(), terminalIo(), scriptedIo()
└── testing/                                  # Plane 4: Test harness (@sibylline-labs/hera/testing)
    ├── index.ts
    ├── hera-test.ts                          # HeraTest composite namespace
    ├── fixtures/                             # SAMPLE_IDS, makeTestHexKey, makeTestKeyring
    ├── context/                              # makeTestLayer, makeTestCtx, makeTestTenantCtx, withTestEnv
    ├── runner/                               # runTest, runTestExit, advanceClock, setClock; makeTestRunner (HeraTest.runner): fake process Runner
    ├── http-rpc/                             # makeTestRouteRequest, makeTestRpcDouble, parseProblemDetailsResponse
    ├── authority/                            # makeTestAuthority (HeraTest.authority): fake HeraAuthorityVerifier, fails closed
    ├── flags/                                # makeTestFlags (HeraTest.flags): in-memory HeraFlagReader on HeraFlags.fromSource
    ├── object-store/                         # makeTestObjectStore (HeraTest.objectStore): in-memory HeraObjectStoreClient
    ├── telemetry/                            # makeTestTelemetry (HeraTest.telemetry): real HeraTelemetry over an in-memory OTLP host
    ├── agent/                                # @sibylline-labs/hera/testing/agent: HeraAgentTest, scripted-model (the egress seam's scripted upstream)
    ├── sql-cost/                             # @sibylline-labs/hera/testing/sql-cost: makeTestSqlCost (HeraTest.sqlCost), no node:* or cloudflare:* imports
    ├── dst/                                  # @sibylline-labs/hera/testing/dst, and `@sibylline-labs/hera/dst` (same barrel, for a deployed page): deterministic simulation, no node:*, cloudflare:* or effect imports
    │   ├── index.ts                          # HeraDst namespace & barrel
    │   ├── types.ts                          # DstSuite, DstPlan, DstFault, DstContext, trace events
    │   ├── prng.ts                           # Mulberry32, one stream per (seed, step)
    │   ├── plan.ts                           # Seed -> plan: start times and faults
    │   ├── simulate.ts                       # Virtual-time event loop: interleaving, faults, trace, invariants
    │   ├── shrink.ts                         # Delta-shrinker over steps and faults
    │   ├── seed.ts                           # Pinned seed (--dst-seed, DST_SEED) and the repro command
    │   ├── storage.ts                        # DoStorage: in-memory, and over a Durable Object's storage
    │   ├── run.ts                            # runDst / runDstAsync, replay, report, assertDstPassed
    │   ├── obligations/                      # @sibylline-labs/hera/testing/dst/obligations: shared/ (attestation, sha256, the webhook drain loop), private-field/ (differential pair fuzzer), custody/ (canaries, hostile HTML, pipeline), value-conservation/ (ledger, flows over the twins, invariants), actor-turn-fencing/ (StepStore turn fence, rail), errand-crash-recovery/ (workflow steps, rail), external-webhook-lifecycle/ (lifecycle funnel, filing, closing, webhooks, audit)
    │   └── twins/                            # @sibylline-labs/hera/testing/dst/twins: card-issuer, money-rail (fx, transfer-timeline), merchant/ (store, ucp, page), external-entity, webhooks, shared (seeded draws)
    ├── workers-stub/                         # /testing/cloudflare-workers and /testing/cloudflare-workflows stubs & /testing/bun-preload (outside workerd)
    └── durable-object/                       # @sibylline-labs/hera/testing/durable-object: in-memory SQLite DO harness, hibernatable test sockets, DO-backed layer & HeraTest
```

---

## Code Hygiene Standards

### 1. Maximum 300 Lines per File

Every `.ts` file under `src/` must be **≤ 300 lines** (enforced by [`test/hygiene/repo-layout.test.ts`](../../test/hygiene/repo-layout.test.ts)). When a module grows beyond ~220 lines, split it along domain responsibilities:
- Separate **types/schemas** (`types.ts`, `schema.ts`) from **core operations** (`client.ts`, `runner.ts`, `tenant-do.ts`) and **pure leaf helpers** (`headers.ts`, `sanitizers.ts`, `retry-after.ts`, `pair-types.ts`).

### 2. No Inline Trivial Helpers Inside Core Functions

Do **not** define pure helper functions (header normalizers, AST walkers, retry-after parsers, secret scrubbers, SQLite row normalizers) inside the body of a route builder, Effect generator, or class method. Extract them to a dedicated leaf module so they can be unit-tested directly and keep core control flow concise.

### 3. No Private References in the Public Tree

Every file `git archive` ships (all tracked files except the `export-ignore` paths in [`.gitattributes`](../../.gitattributes)) carries no tracker key, private register label, private-org URL or internal product name (enforced by [`test/hygiene/public-tree.test.ts`](../../test/hygiene/public-tree.test.ts)), and no secret-shaped string: the CI `secrets` job runs the default gitleaks rules with no allowlist ([`.gitleaks.toml`](../../.gitleaks.toml)), so assemble a scanner-shaped fixture at run time. Write what the code does and why; leave the ticket that asked for it to the PR.

### 4. Adding a New Module or Subpath

When adding a new capability:
1. Place it in the appropriate plane (`src/core/`, `src/server/`, `src/cli/`, or `src/testing/`). A product wire contract is not framework code: it belongs in the contracts package that consumes Hera as a peer.
2. Re-export its public API from the domain's `index.ts` barrel and the plane's `index.ts` barrel.
3. If it belongs on the Worker/Server surface, re-export it from `src/index.ts`. If it is CLI-only, re-export it **only** from `src/cli/index.ts`.
4. Add unit tests under `test/` and update the relevant guide under `docs/guides/`.
5. Run `bun run typecheck`, `bun run lint`, and `bun run test`.

### 5. The Posture-Check Surface Registry

`.claude/surfaces.yml` registers the `secrets` surface (redaction, secret readers, scrubbers) that `/posture-check` grades a diff against, and `thoughts/vocabulary/secrets.md` holds its defect classes. The registry, its taxonomy and its guard test are maintainer-only and are not part of the public tree. When you move or rename a listed file, update the registry in the same change: `test/hygiene/surfaces.test.ts` fails on a path that no longer resolves or a missing taxonomy file. Entries are exact files or `dir/**`.
