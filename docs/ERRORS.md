# Error Catalog, Error Envelope & CLI Exit Codes

`@sibylline-labs/hera` provides two purpose-built error systems matched to their execution plane:
1. **`HeraError` (`@sibylline-labs/hera/errors`, `src/core/errors/`)**: Closed-catalog yieldable `Data.TaggedError` for HTTP routes, Worker RPC, and Durable Objects, serializing to RFC 7807 problem details (`application/problem+json`) with `code` as an extension member.
2. **`ErisError` (`@sibylline-labs/hera/cli`, `src/cli/errors/`)**: Structured CLI error with deterministic exit codes (`1`, `2`, `3`, `124`) and a failure block (`ERROR <what>`, `slug:`, `fix:`, `docs:`).

---

## 1. `HeraError` & The Closed Error Catalog (`src/core/errors/`)

`HeraError` restricts HTTP status codes to the closed `HeraErrorStatus` union (`400 | 401 | 402 | 403 | 404 | 405 | 409 | 412 | 413 | 422 | 429 | 500 | 502 | 503 | 504`) and maps every refusal code in `HERA_ERROR_CATALOG` (plus template codes `${string}_unconfigured`, `${string}_invalid_config`, `${string}_unavailable`) to a deterministic status and public-safe message.

### Status Factory Methods & Catalog Codes

| Factory Method | Default Code | HTTP Status | Selected Catalog Codes in Band |
|---|---|---|---|
| `HeraError.badRequest(msg?, opts?)` | `bad_request` | `400` | `bad_request`, `invalid_request`, `invalid_body`, `invalid_request_body`, `invalid_query`, `invalid_headers`, `invalid_params`, `invalid_path_params`, `invalid_json`, `invalid_rpc_input`, `invalid_cursor`, `agent_tool_input_invalid`, `agent_model_refused` |
| `HeraError.unauthorized(msg?, opts?)` | `unauthorized` | `401` | `unauthorized`, `invalid_token`, `revoked`, `org_mismatch`, `invalid_session`, `invalid_signature`, `token_expired` |
| `HeraError.paymentRequired(msg?, opts?)` | `entitlement_lapsed` | `402` | `entitlement_lapsed`, `no_seat` |
| `HeraError.forbidden(msg?, opts?)` | `forbidden` | `403` | `forbidden`, `scope_denied`, `insufficient_scope`, `origin_denied`, `admin_required`, `actor_kind_denied`, `linear_input_forbidden`, `agent_egress_host_denied` |
| `HeraError.notFound(msg?, opts?)` | `not_found` | `404` | `not_found`, `route_not_found`, `org_not_found`, `receipt_not_found`, `cluster_not_found`, `resource_not_found` |
| `HeraError.methodNotAllowed(msg?, opts?)` | `method_not_allowed` | `405` | `method_not_allowed` |
| `HeraError.conflict(msg?, opts?)` | `conflict` | `409` | `conflict`, `linear_disconnected`, `org_one_bound`, `already_bound`, `workspace_taken`, `idempotency_conflict` |
| `HeraError.preconditionFailed(msg?, opts?)` | `precondition_failed` | `412` | `precondition_failed` (a failed `If-Match` / `If-None-Match`, e.g. [`HeraObjectStore`](guides/object-store.md#4-errors)) |
| `HeraError.payloadTooLarge(msg?, opts?)` | `payload_too_large` | `413` | `payload_too_large` |
| `HeraError.unprocessable(msg?, opts?)` | `unprocessable_entity` | `422` | `unprocessable_entity`, `invalid_spec`, `unsupported_contract_version` |
| `HeraError.rateLimited(msg?, opts?)` | `rate_limited` | `429` | `rate_limited`, `quota_exceeded` |
| `HeraError.internal(msg?, opts?)` | `internal_error` | `500` | `internal_error` |
| `HeraError.badGateway(msg?, opts?)` | `bad_gateway` | `502` | `bad_gateway`, `upstream_error` |
| `HeraError.serviceUnavailable(msg?, opts?)` | `service_unavailable` | `503` | `service_unavailable`, `internal_unavailable`, `secret_unconfigured`, `secret_invalid`, `agent_egress_unconfigured`, `${service}_unavailable` |
| `new HeraError({ code: "gateway_timeout", httpStatus: 504 })` | `gateway_timeout` | `504` | `gateway_timeout` (an upstream did not answer in time; no factory method) |

### Agent plane codes (`@sibylline-labs/hera/agent`)

These codes are raised inside an agent Durable Object. They never reach an HTTP client directly, so a consumer that surfaces one on a route maps it at its own door. See [the agent guide](guides/agent.md).

#### `agent_tool_input_invalid`

`400`. The model's raw tool arguments failed the tool's Effect Schema. Hera decodes the raw arguments strictly in Pi's `prepareArguments`, before Pi coerces them (for example, `{key:3}` against a string schema). Pi records the call as an error tool result for the model, and `execute` never runs. Fix: correct the tool's `input` schema or the prompt. The issue summary goes to the model and never to logs.

#### `agent_model_refused`

`400`. A model given in code (`Hera.agent`, `submit({ model })`, `HeraAgentEgress.make`, `HeraAgentModelDial.make`) has an unknown `tier` or `effort`, a `fallback` on the primary's own tier, a malformed or banned `id` (`gemini-2.5-flash`, `gemini-4-argon`) or an unknown `thinkingLevel`, or the model variable's name is not snake_case. The error names the field, never the value. A bad value in a managed variable never raises it: the run uses the code default. Fix: correct the value; check an untrusted id first with `HeraAgentModels.isAllowed`.

#### `agent_egress_host_denied`

`403`. A model request's `baseUrl` host is not in `HERA_AGENT_EGRESS_HOSTS` (`gateway.ai.cloudflare.com`), or the URL is not `https`. The request is refused before it leaves the object, and the generation ends `stopReason: "error"`. Fix: route through `HeraAgentEgress`, whose base URL is the AI Gateway `google-ai-studio` route. Widen only by editing the allowlist.

#### `agent_egress_unconfigured`

`503`. `HeraAgentEgress` was built without a required value (`accountId`, `gateway` or `apiKey`). Fix: bind the consumer's Worker secrets and vars. The Gemini API key is a Worker secret. The gateway token is optional and is sent as `cf-aig-authorization` only when set.

### Workflow codes (`@sibylline-labs/hera/workflow`)

These are the `reason` of a `HeraWorkflowStepError`, which a step fails with inside `run`, and the `[reason]` at the start of an errored instance's message. A step that failed with a Hera error keeps that error's own code. See [the workflows guide](guides/workflows.md).

#### `workflow_event_type_invalid`

`step.waitForEvent` was given a `type` that Cloudflare refuses in production. It takes 1 to 100 letters, digits, `-` and `_`, and does not start with `-`. Fix: replace `.` and `:` with `_`, in the sender too.

#### `workflow_result_unserializable`

A step's result holds an `Error`, a function, a `Redacted` or a class instance, which the platform would store stripped or in the clear. The step is not retried. Fix: return plain data.

#### `workflow_timeout`

An event did not arrive within `timeout`, or the last attempt of a step ran past its own. Fix: handle the reason in `run`, or raise the timeout.

#### `workflow_defect`

Every attempt of a step died of an unexpected error. Fix: find the `hera.workflow.attempt_defect` log line, which has the class name and fingerprint.

#### `workflow_step_failed`

The platform refused the step itself, for example for a malformed `config`. `detail` is the platform's own message. Fix: correct what it names.

`payload_too_large` and `invalid_request` have their usual meaning: a result or payload over 1 MiB, and a payload that does not match its schema.

### Service Worker codes (`Hera.createWorker`)

`ctx.tenantDo` and `dispatch` fail with these. See [the guide](guides/v1-boundaries.md#6-a-worker-from-its-pragmats-heracreateworker).

#### `DurableObjectNotOwnedError`

`403 forbidden`. `reason: "binding_not_owned"`: the service's `owns.durableObjects` does not list the binding. Fix: call the owning service through a declared client, or declare the object if this service owns it. `reason: "tenant_not_org_scoped"`: the spec's `tenant.keyPattern` is not `org:<ulid>`. Fix: declare the org tenant, or read a namespace that is not per org from `ctx.env`.

#### `DurableObjectUnavailableError`

`503 durable_object_unavailable`. `reason: "binding_missing"`: `env` holds no Durable Object namespace under an owned binding. Fix: bind it in the Worker's config for that environment. `reason: "lookup_failed"`: the namespace refused the lookup. Local workerd pins no jurisdiction, so set `HERA_LOCAL_WORKERD=1` in `.dev.vars`, and never on a deployed Worker.

#### `TenantIdentityError`

`400 invalid_subject`. The invocation's `org` is not a proof (`HeraVerifiedOrg`), so a bare `OrgId` is refused; or it is `null` on a service-binding door (one with `exposure: "binding"`, or with none stated) of a service that declares a `tenant`; or it is not `null` in a Worker built with `singleTenant`; or it is `null` where a handler called `tenantDo`. Fix: when the Worker has no org at all, build it with [`singleTenant`](guides/v1-boundaries.md#a-worker-with-no-org-singletenant), pass `null` and read the object from `ctx.env`. Otherwise pass what `Hera.verifiedOrg(verifier(...))` answered, or `ctx.verifiedOrg` in a `Hera.authedRoute` handler. `ctx.verifiedOrg` is refused when the route has no `resolveAuth` and was passed no `tenant`: give it one. A proof built by another installed copy of Hera is refused too. `Hera.verifiedOrg` fails with this error when the verifier's payload has a malformed `orgId`.

### Defining Domain Errors (`HeraError.define`)

Use `HeraError.define` to create typed, yieldable domain error classes with schema-validated extension fields:

```ts
import * as Schema from "effect/Schema";
import { HeraError, OrgId } from "@sibylline-labs/hera";

export class WorkspaceTakenError extends HeraError.define("WorkspaceTakenError", {
  code: "workspace_taken",
  status: 409,
  fields: {
    orgId: OrgId,
    workspaceSlug: Schema.String,
  },
}) {}
```

#### Fields that stay in process (`internal`)

Every declared field reaches the caller, on both wires. Name a field in `internal` when it holds text the caller must not read, such as a caught error's message:

```ts
import * as Schema from "effect/Schema";
import { HeraError } from "@sibylline-labs/hera";

export class ImportFailedError extends HeraError.define("ImportFailedError", {
  code: "internal_error",
  fields: { step: Schema.String, reason: Schema.String },
  internal: ["reason"],
}) {}
```

`error.reason` still reads on the instance, and `error.internalFields` answers `{ reason }`. The RPC envelope, the problem+json body and `toJSON()` carry `step` alone. A logger writes the field only under [`errorMessages: "scrubbed"`](guides/logging.md#keeping-an-errors-reason-errormessages). A name that is not a declared field is a type error, and so are `requestId`, `retryAfter`, `retry_after` and `retryable`, which Hera reads itself.

`HeraSqlError`, `HeraMigrationError`, `SyncTxAsyncViolationError` and `TenantIdentityError` keep `reason` internal, since SQLite's own text names tables and columns.

#### Errors from a raw stub method

When a public method of a Durable Object or a `WorkerEntrypoint` throws without going through `Hera.rpcMethod`, workerd copies the error's own properties to the caller. These are not own properties, so they stay in process here too:

- An `internal` field, and the `cause`, of a `HeraError` or a defined error.
- The `cause`, `body` and `graphqlErrors` of a `HeraHttpError`, and the `body` of a `RateLimitedError`.

Each still reads on the instance (`error.body`), but `Object.keys(error)` and `{ ...error }` leave it out, and `"body" in error` is always true: compare the value with `undefined`. Everything else crosses as it is:

- The other declared fields, and `requestId`, `retryAfter` and `issues`. A field whose name looks like a credential is not masked, as the RPC envelope would mask it.
- The message and the stack.
- The `url` of a `HeraHttpError` or a `RateLimitedError`, which the message holds too.
- Every property of an error that is not one of these classes, a plain `Error`'s `cause` included.

Answer through [`Hera.rpcMethod`](guides/workers-and-routes.md), or wrap the call in [`Hera.entry`](guides/telemetry.md#durable-object-entries-and-heraentry), to choose what the caller reads.

`HeraError.define` accepts catalog codes only. A service's own vocabulary goes through a registry.

### Service Domain Codes (`HeraError.codes`)

A consuming service declares the failure codes it owns, each with its status, in a registry. This keeps
product vocabulary out of `HERA_ERROR_CATALOG` while those codes still cross `rpcMethod` and problem+json
at their declared status (a code the catalog does not know otherwise falls to `503`).

```ts
import * as Schema from "effect/Schema";
import { HeraError } from "@sibylline-labs/hera";

export const AccountsCodes = HeraError.codes("accounts", {
  member_deactivated: { status: 403 },
  slow_down: { status: 400, publicMessage: "Polling too fast" },
});

export const MemberDeactivated = AccountsCodes.define("MemberDeactivated", {
  code: "member_deactivated",
});
export const DeviceCodeSlowDown = AccountsCodes.define("DeviceCodeSlowDown", {
  code: "slow_down",
  fields: { interval: Schema.Number },
});

// In a handler: `yield* new DeviceCodeSlowDown({ interval: 10 })`,
// or, with no class: `Effect.fail(AccountsCodes.make("member_deactivated"))`.
```

| Member | What it does |
|---|---|
| `codes.<code>` | The code as a `HeraDomainErrorCode<"<code>">`. A raw string never type-checks as one. |
| `define(tag, { code, publicMessage?, fields?, internal? })` | A `HeraError.define`-style class at the registry's status. |
| `make(code, options?)` | A plain `HeraError` at the registry's status. |
| `has(u)`, `status(code)`, `resolve(code)` | Lookups. `resolve` is what `Hera.rpcClient`'s `codes` option reads. |

Rules, checked when the registry is built (a type error for a literal spec, and a thrown `Error` at module
init):

- A code is lower snake_case.
- A code cannot be a catalog code or end in a template suffix (`_unconfigured`, `_invalid_config`,
  `_unavailable`).
- A status is a `HeraErrorStatus`.

**Extra wire values ride `fields`.** A defined error's `fields` reach the RPC wire as
`HeraRpcFail.fields`, and problem+json both as `fields` and spread at the top level (Section 2). So an
RFC 8628 `slow_down` carries its raised poll interval as `fields.interval` on the RPC wire and as
`interval` in problem+json. `HeraRpcFail` has no per-code top-level keys.

**The caller keeps the code only when it knows the registry.** Pass it to the client:
`Hera.rpcClient(env.ACCOUNTS, { service: "accounts", codes: [AccountsCodes] })`. A declared code then
rehydrates with the registry's status and message; a code no registry declares maps to
`<service>_unavailable`.

**A transport failure is `<service>_unavailable` whatever the retry policy.** A rejected or timed-out
call (`Hera.rpcClient`'s opt-in `retry`, see the [RPC guide](guides/workers-and-routes.md)) fails
`503 <service>_unavailable` (`service_unavailable` for an unnamed client) with `fields.retryable`,
and, when `retry` is set, `fields.attempts` and `fields.timedOut`. No new code is added for a timeout.

---

### External client codes (`ClientAccessCodes`)

`ClientRegistry` and `OAuthGrants` (`@sibylline-labs/hera/oauth`) refuse with these. Each renders as
`urn:hera:error:<code>` ([guide](guides/external-clients.md#6-errors)).

| Code | Status | When | Fix |
|---|---|---|---|
| `invalid_client` | 401 | a call or an operator names an app that is unknown or retired | check the client id |
| `contact_unverified` | 403 | `spend` on an app whose contact address is not confirmed | the owner redeems a contact code |
| `client_suspended` | 403 | `spend` or `update` on a suspended app | the operator reinstates it |
| `app_not_found` | 404 | the app is unknown, retired or someone else's, which it does not say | check the id and the owner |
| `app_not_active` | 409 | `addHolder`, or `suspend` / `reinstate` from a state that has no such step | read `standing` first |
| `client_id_taken` | 409 | `register` under an id that holds an app or a retired one | mint a new id |
| `details_fixed` | 409 | `mayReplace` refused the update | register another app |
| `contact_confirmed` | 409 | `issueCode` on an app past `pending_contact` | nothing is owed |
| `contact_refused` | 422 | the code is wrong, used, expired or guessed out | issue a new one |
| `consent_refused` | 422 | `storeCode` for a retired app or a closed account | start again from the app |
| `wrong_object` | 400 | a method asked of an object of another kind | use the typed clients |

A day's quota or an hour's codes used up is `rate_limited` (429) with `retryAfter`. An unset or short
`otpKey` is `secret_unconfigured` (503).

## 2. Error Envelope Wire Format

Route boundaries (`publicRoute`, `authedRoute`, `tenantRoute`) answer every expected `HeraError`, decode failure and caught defect through `HeraError.toResponse(error, { requestId })`. The body is an RFC 7807 problem details object. The response is `Content-Type: application/problem+json; charset=utf-8` with `Cache-Control: no-store` and `X-Request-Id`, plus `WWW-Authenticate: Bearer` on a 401 and `Retry-After` when `retry_after` is set. A `POST` whose body fails `Schema.Struct({ orgId: OrgId })` returns:

```json
{
  "type": "urn:hera:error:invalid_request_body",
  "title": "Invalid request body",
  "status": 400,
  "detail": "Invalid request body",
  "code": "invalid_request_body",
  "issues": [
    {
      "path": ["orgId"],
      "code": "Filter",
      "expected": "OrgId matching /^(?:org_)?[0-9A-HJKMNP-TV-Z]{26}$/u",
      "message": "Expected OrgId matching /^(?:org_)?[0-9A-HJKMNP-TV-Z]{26}$/u"
    }
  ],
  "request_id": "req_01HZX8VQXZ9K0M1N2P3Q4R5S6T"
}
```

- RFC 7807 members: `type` is `urn:hera:error:<code>` (`HERA_PROBLEM_TYPE_PREFIX`), `title` is the catalog message for the code (the same for every occurrence of a `type`), `status` mirrors the HTTP status, and `detail` is this error's public message.
- Extension members: `code` is the closed-catalog code, so a consumer can switch on `code` or `type`. `request_id`, `retry_after`, `issues` and `fields` appear only when set. Sanitized `fields` from `HeraError.define` are also spread at the top level, except reserved keys (RFC members included).
- There is no `ok` member. The `{ ok: false, status, code, … }` POJO is the Worker RPC contract that `Hera.rpcMethod` returns, not the HTTP wire.
- `error.toProblemDetails({ requestId })` returns this body as a typed `HeraProblemDetails`, without the top-level `fields` spread.
- `HeraHttp.toProblemResponse(error, init?)` is the same serializer: it delegates to `HeraError.toResponse` and merges `init.headers`.
- A raw success (`HeraHttp.raw`, see [workers-and-routes.md](guides/workers-and-routes.md#success-replies-envelope-or-raw)) changes only the success side: a failure from the same route is still this problem+json body.

### Security & Redaction Guarantees

- **Zero Rejected Value Echoing**: `HeraSchema` decoders strip rejected input values so a malformed secret or token sent in a request payload is never echoed back in `issues`.
- **Forbidden Field Stripping**: `sanitizeErrorFields` strips reserved envelope keys and any secret-like field names (`secret`, `token`, `password`, `authorization`, `cookie`, `api_key`, `private_key`) before serialization. The names are masked at every depth, inside records, arrays, `Map`s, `Set`s and what a `toJSON()` answers, in the RPC envelope and the problem+json body alike. Below the top level a bare `key` or `keys` is an ordinary identifier and is left alone, the reserved keys are kept, and a nested `Error` that holds a secret-like name is dropped. The rule reads names only: a secret inside free text or an unnamed array item is not masked.
- **Internal Fields**: a field a `HeraError.define` class names in `internal` is on neither reply ([above](#fields-that-stay-in-process-internal)). Hera's storage errors name `reason`, so a failed statement answers `500` without SQLite's text.
- **Fields Never Break the Reply**: no value in `fields` makes `new HeraError`, `toResponse()` or an RPC reply throw. A value with nothing to replace is passed on as it is and renders through its own `toJSON`. One that holds a secret-like name and has a `toJSON` is replaced by its masked `toJSON()` answer, on both replies. What cannot be shown is replaced:

  | Value | RPC envelope | problem+json |
  |---|---|---|
  | a getter or `toJSON` that throws, a revoked `Proxy` | `"[UNREADABLE]"` | `"[UNREADABLE]"` |
  | a top-level field structured clone refuses, such as a detached buffer | `"[UNREADABLE]"` | as JSON writes it |
  | nested more than 200 levels deep, or past 100,000 nested members in all | `"[TRUNCATED]"` | `"[TRUNCATED]"` |
  | a cycle | kept | `"[Circular]"` |
  | a `bigint` | kept | a decimal string |

  If the problem+json body still cannot be written (a nested `Error` whose `toJSON` throws, a body of more than 500,000 members), the reply keeps its status, code and message and goes without `fields` and `issues`. An RPC reply goes without `issues` that throw when read.
- **Closed 503 Defect Boundary**: Unhandled defects (`Cause.die`) caught at HTTP or RPC boundaries log the defect metadata internally and return a closed `503 internal_unavailable` problem details response without stack traces or internal SQL details.
- **Authority-Guarded Routes**: `Hera.authedRoute` with `authority` cuts the exact held credential, then credential shapes, from every field it renders, drops the error's `cause` and `issues`, and dies with `HeraAuthorityVerifierDefect` when any part of the authority step throws. Its slugs are below.
- **Queue Consumer Boundary**: `Hera.queueConsumer` adds no error code. It reads `fields.retryable === true` on a `HeraError` (`definedFields` on a `HeraError.define` instance) to choose a delayed `retryAll`, and logs `hera.queue.batch_retry` (warn), `hera.queue.batch_failed`, `hera.queue.batch_defect` (defect class name only), `hera.queue.message_invalid` (decode paths and codes only) and `hera.queue.settle_failed` (all error). With `settle: "message"` or `"group"` the outcome lines are `hera.queue.message_retry` (warn), `hera.queue.message_failed` and `hera.queue.message_defect` (error), one per failed message or group, with `messageIds` and never the group key. See [the guide](guides/workers-and-routes.md#3-queue-consumers-heraqueueconsumer).


### Authority-guarded route slugs (`Hera.authedRoute` `authority`)

A refusal is `403` `code: forbidden` with the verifier's own code in `slug` (see [the guide](guides/workers-and-routes.md#authority-guarded-routes-authority)). Hera adds these:

#### `authority-credential-missing`

`403`. The route's `credential` reader returned `undefined` or an empty value, so the verifier was not called and the handler did not run. Fix: send the credential the route reads (its header or body field) and retry.

#### `authority-refused`

`403`. The verifier refused with a code that contained the credential or a credential shape, so Hera replaced the code. Fix: build refusal codes from fixed kebab-case words, never from request input; the verifier's `what` and `fix` are shown with the credential redacted.

#### `authority-verifier-unavailable`

`503` `service_unavailable`, `retryable: true`, with `retry_after` when the verifier was rate limited. The verifier's transport failed, it failed outside the error catalogue, or its layer failed with a code Hera could not show. Fix: retry after `retry_after` under the caller's idempotency key; if it persists, check the verifier's own service.

---

## 3. CLI Error Taxonomy & Exit Codes (`ErisError`, `src/cli/errors/`)

In `@sibylline-labs/hera/cli`, `ErisError` (fields `slug`, `what`, `fix?`, `docs?`, `exitCode`, `cause?`) maps every failure class to a deterministic exit code and renders a human diagnostic block with automatic credential scrubbing (`scrubFreeText`):

```
ERROR <what>
slug: <slug>
fix: <fix line>
docs: <ERIS_HOME>/docs/ERRORS.md#<slug>
docs: <docs base>/docs/ERRORS.md#<slug>
```

The `docs/ERRORS.md` path is the default for an error that carries no `docs`, including the errors `HeraCli.verb` builds itself (argument-decode `usage`, `cli-internal-error`) and authority refusals. A CLI with a different catalog file or docs site sets `docs: { base?, path? }` on the verb, or `docsBase` / `docsPath` in the per-run `HeraCliCtxInput`, which wins over the verb's value.

Each non-blank line of `fix` prints as its own `fix: ` row. When `fix` is omitted or blank the block has no `fix:` line.

| Factory Method | Exit Code | Typical Cause |
|---|---|---|
| *(Success)* | `0` | Verb completed normally |
| `ErisError.operational(slug, fields)` | `1` | Runtime, subprocess, or local operational failure; also any unexpected defect (`cli-internal-error`) |
| `ErisError.usage(slug, fields)` | `2` | Invalid CLI flags or schema decode failure on argv |
| `ErisError.precondition(slug, fields)` | `3` | A required precondition is not met (for example a missing credential or lock) |
| `ErisError.timeout(slug, fields)` | `124` | Command or network timeout |

Filesystem slugs from `@sibylline-labs/hera/cli/fs`:

- `lock-held`: `DirLock` found the lock held by a live, non-stale process.
- `dir-swap-failed`: `swapDirAtomic` could not write or swap in the new directory; the previous one is untouched.
- `dir-swap-refused` (exit code `3`): a file path given to `swapDirAtomic` leaves the directory, or the target is not a directory. Nothing was written.
- `dir-swap-rollback-failed`: a first swap over a real directory failed and the directory could not be put back; `what` names the `.prev` copy that holds it, and running the command again restores it.
- `pair-writer-failed`: `writePairEffect` did not land the `.env` set; the previous set is intact and the stage removed.
- `pair-writer-rollback-failed`: a rollback inside `writePairEffect` failed; `what` names the snapshot under the kept `.eris-pull.*/prev/` to recover from.

Process slug from `@sibylline-labs/hera/cli/process`:

- `runner-spawn-failed`: `Runner.spawnDetached` or `Runner.runInteractive` could not start the command, or a `runInteractive` `onStart` callback threw and the child was stopped; `what` is the system's reason, or says the callback threw. Fix: check that the command is installed and on `PATH`, and that `cwd` exists. `Runner.run` answers exit code `127` with the reason on `stderr` instead.

`ErisError.fromHttpError(err)` maps a `HeraHttpError` or `RateLimitedError` from `HeraHttp`: a timeout becomes `timeout` (`124`), a rate limit becomes `operational` (`1`) with the `Retry-After` hint in `fix`, a refused redirect (`RedirectRefused`, `http-redirect-refused`) becomes `operational` (`1`) with a `fix` hint to call the final target URL directly, and any other HTTP failure (`GraphqlError` included) becomes `operational` (`1`).

## 4. Outbound HTTP Errors (`src/core/http/`)

Outbound calls fail with tagged errors, not `HeraError`: they describe what an upstream did, not a refusal this service serves.

| Error | `reason` | `slug` | When |
|---|---|---|---|
| `HeraHttpError` | `Timeout` | `http-timeout` | The whole exchange exceeded `timeoutMs`, or `HeraHttp.stream` had no accepted reply within `headerTimeoutMs` |
| `HeraHttpError` | `Timeout` | `http-idle-timeout` | A live `HeraHttp.stream` body sent nothing for `idleTimeoutMs` while a read was waiting. The reader gets it, not the Effect. Reconnect, or raise `idleTimeoutMs` above the upstream's keepalive interval |
| `HeraHttpError` | `PayloadTooLarge` | `http-payload-too-large` | The body exceeded `maxBytes` |
| `HeraHttpError` | `NetworkError` | `http-network-error` | `fetch` or the body read threw, or `HeraHttp.graphql` had a credential and a `url` that `HeraHttp.bearerOrigin` refuses (`http:` off loopback): nothing was sent, there is no `status`, and `cause` says why. Use an `https:` URL. `HeraHttp.forward` answers the same for a refused `origin`, `path` or header value, with a `cause` that starts `HeraHttp.forward:` ([guide](guides/cli-and-http.md#relaying-a-request-to-another-origin-herahttpforward)) |
| `HeraHttpError` | `RedirectRefused` | `http-redirect-refused` | `redirect: "refuse"`, `"error"`, or `"manual"` (without `allowRedirect: true`) received a 3xx (or `opaqueredirect`); the body is cancelled unread, `status` holds the 3xx code, and neither `Location` nor `body` is echoed |
| `HeraHttpError` | `HttpStatusError` | `http-status-error` | Any other non-2xx (`1xx` / `101 Switching Protocols` included, and for `HeraHttp.graphql`, a 3xx too: it never follows redirects); on `1xx` (`100`..`199`), the stream and any runtime `webSocket` handle are closed unread at once with `body: ""`, otherwise `body` holds the bounded text. For `HeraHttp.graphql`, a body that is a JSON object with a non-empty `errors` list also fills `graphqlErrors` (bounded as for `GraphqlError`). `HeraHttp.forward` relays every other status and fails with this only for a `1xx` that is not a usable upgrade, or a status over 599 |
| `HeraHttpError` | `DecodeError` | `http-decode-error` | The body was not JSON, or failed `schema` (GraphQL: not a JSON object, or `data` failed `schema`) |
| `HeraHttpError` | `GraphqlError` | `http-graphql-error` | A GraphQL reply carried a non-empty or non-list `errors`; entries on `graphqlErrors` hold the upstream's raw message text (at most 20, 500 chars each), while `message` carries the count only |
| `RateLimitedError` | — | `http-rate-limited` | HTTP `429`; `retryAfterSeconds` / `retryAfterMs` from `Retry-After`, never auto-retried |
| `HeraHttpError` | `NetworkError` | `ws-url-refused` | `HeraWebSocket.session`: The URL is not `https:`/`wss:` (or loopback), carries userinfo, or `allowUrl` answered `false`; nothing was sent. Fix the configured URL |
| `HeraHttpError` | `NetworkError` | `ws-connect-failed` | `HeraWebSocket.session`: The upgrade `fetch` threw; `cause` is the thrown error's `name`. Retry |
| `HeraHttpError` | `HttpStatusError` | `ws-upgrade-refused` | `HeraWebSocket.session`: The reply was not a `101` with a socket. Check `status`; a `3xx` is `http-redirect-refused` and a `429` is `http-rate-limited` |
| `HeraHttpError` | `NetworkError` | `ws-protocol-mismatch` | `HeraWebSocket.session`: The server selected a subprotocol outside `acceptProtocols`. Fix the requested protocols or the server |
| `HeraHttpError` | `Timeout` | `ws-handshake-timeout` | `HeraWebSocket.session`: No upgrade reply within `handshakeTimeoutMs`. Retry |
| `HeraHttpError` | `Timeout` | `ws-session-timeout` | `HeraWebSocket.session`: The session passed `timeoutMs`. Raise it if the work is really that long |
| `HeraHttpError` | `PayloadTooLarge` | `ws-payload-too-large` | `HeraWebSocket.session`: Inbound frames passed `maxBytes`. Raise the cap if the reply is really that large |
| `HeraHttpError` | `NetworkError` | `ws-closed-early` | `HeraWebSocket.session`: The socket closed before your effect returned; `cause.closeCode` when a close event said. Treat what was read as partial |
| `HeraHttpError` | `NetworkError` | `ws-socket-failed` | `HeraWebSocket.session`: `accept` threw or the socket reported an error. Retry |
| `HeraHttpError` | `NetworkError` | `ws-send-failed` | `HeraWebSocket.session`: `send` threw. Retry the session |
| `HeraHttpError` | `DecodeError` | `ws-frame-unreadable` | `HeraWebSocket.session`: A frame was neither text nor binary, or its `Blob` could not be read |
| `HeraSseReadError` | `FrameTooLarge` | `sse-frame-too-large` | `HeraHttp.sseRead` held more than `maxFrameBytes` for one event. Raise the cap only if the upstream's events are really that large |
| `HeraSseReadError` | `BodyTooLarge` | `sse-body-too-large` | The stream passed `maxBytes`; the events that ended inside the cap were yielded first. Raise the cap for a longer stream |
| `HeraSseReadError` | `Incomplete` | `sse-incomplete` | The body ended before `sentinel`, or part-way through an event. Treat what was read as a partial answer and retry the request |
| `HeraSseReadError` | `ReadFailed` | `sse-read-failed` | Reading the body threw; `errorName` is the thrown error's `name`, and its message is never kept. Retry the request |
| `HeraOAuth2Error` | `invalid_grant` | `oauth2-invalid-grant` | Token endpoint answered 400 with `error=invalid_grant`: the code or refresh token is dead |
| `HeraOAuth2Error` | `invalid_client` | `oauth2-invalid-client` | Token endpoint answered 400/401 with `error=invalid_client`: our client credentials are wrong |
| `HeraOAuth2Error` | `upstream` | `oauth2-upstream` | Anything else, a 3xx included (redirects are never followed), and a `tokenUrl` or `revokeUrl` that `HeraHttp.bearerOrigin` refuses (`NetworkError`, nothing sent); `upstream` names the `HeraHttpError` reason, `RateLimited` (with `retryAfterMs`) or `DecodeError` for an unusable token pair |

`HeraHttp.readRefusal` and `HeraHttp.readReply` fail with none of these: they answer a refusal as a value (`HeraRefusal`), with the upstream's own `code` ([guide](guides/cli-and-http.md#reading-a-refusal-back-herahttpreadrefusal-herahttpreadreply)). The one code of their own is [`unexpected_response`](#unexpected_response).

`HeraOAuth2Error` carries `op`, `url`, `status` and a registered RFC 6749 / RFC 7009 `oauthCode` only: never the response body, a form field or a token, so it is safe to log and serialize.

#### `http-redirect-refused`

`HeraHttpError` (`reason: "RedirectRefused"`). `HeraHttp` ran with `redirect: "refuse"`, `"error"`, or `"manual"` (without `allowRedirect: true`), which sends `redirect: "manual"` to `fetch` and refuses any 3xx (or `opaqueredirect`) response so a pinned credential never follows a redirect or silently reports success on any runtime. `status` carries the upstream 3xx status code, and neither `Location` nor the response body is echoed. Fix: use the final target URL directly, or pass `redirect: "manual"` with `allowRedirect: true` (schemaless requests only) when the caller validates `headers.get("location")` itself before following.

#### `unexpected_response`

The response named no code: its body was not JSON, was over `maxBytes`, was cut off or already read, or is neither problem+json nor `{ "error": { "code" } }`. On a 2xx from `readReply`, the body did not match `schema`; `issues` says where. `bffClient` answers the same code. Fix: look at `status` first, since a proxy's own error page reads this way. Raise `maxBytes` if the body is really that large, or bring `schema` in line with what the service sends.

## 5. Telemetry and Worker Guard Events (`src/core/telemetry/`, `src/server/worker/`)

Except where the table says otherwise, each event is one structured log line carrying `defect_name`
and `exception_fingerprint` only: never a message, a stack or a field the caller supplied.

| Event | Level | Slug | When |
|---|---|---|---|
| `hera.telemetry.unconfigured` | warn | `telemetry-unconfigured` | A `HeraTelemetry` instance with no token began its first invocation: nothing exports, loggers keep the console sink |
| `hera.worker.defect` | error | `worker-defect` | A `Hera.worker` `fetch` (answered `503 internal_unavailable`), `queue` or `scheduled` handler threw (rethrown as `HeraBoundaryDefect`) |
| `hera.bff.failed` | error | `bff-failed` | `Hera.bffPassthrough` answered its `503`: no binding (`error: "Unbound"`), a rejected call, or a request that could not be built. Carries `error` (the name only), `code`, `method` and the caller's `route` label, no defect fields. Fix: bind the service for that environment, or read the upstream Worker's own log |
| `hera.bff.upstream_error` | error | `bff-upstream-error` | The Worker behind a `Hera.bffPassthrough` answered a 5xx, returned as it came. Carries `status`, `method` and `route`, no defect fields |
| `hera.worker.wait_until_rejected` | error | `worker-wait-until-rejected` | A promise passed to a guarded `ctx.waitUntil` rejected, in a `Hera.worker` handler or in a Hera Durable Object (`entrypoint` `do.waitUntil`, with the object's log fields) |
| `hera.alarm.defect` | error | `alarm-defect` | A Durable Object alarm pass rejected; rethrown as `HeraBoundaryDefect` so the alarm retries |
| `hera.entry.defect` | error | `entry-defect` | A Durable Object's `fetch` (answered `503 internal_unavailable`), `webSocketMessage`, `webSocketClose` or `webSocketError` (the socket was closed `1011`) or `alarm` (rethrown as `HeraBoundaryDefect`, so it retries) threw, a callback of its `ctx.blockConcurrencyWhile` rejected (`entrypoint` `do.blockConcurrencyWhile`; the platform resets the object), a migration failed while it woke (`do.migrations`; every call fails until it is fixed), or a call under `Hera.entry` threw; also carries `entrypoint`, `request_id` for a `fetch`, and for `do.migrations` an `error`, written under the logger's [error rules](guides/logging.md#keeping-an-errors-reason-errormessages). Fix: find the throw by its `defect_name` and `exception_fingerprint`; for `do.migrations`, correct the migration that the caller's `HeraMigrationError` names and deploy |
| `hera.state_outbox.flush_failed` | warn | `state-outbox-flush-failed` | A pass could not deliver some states; carries `failedCount` and the first redacted `reason`, no defect fields. They are retried on their backoff |
| `hera.state_outbox.stalled` | error | `state-outbox-stalled` | A state failed `stateOutboxAlertAfterAttempts` deliveries or more; at most one line a pass, with `stalledCount` and the most-attempted state's `channel`, `key`, `version`, `attempts` and redacted `lastError`. It is still retried. Fix: restore the receiver that `deliverStateOutboxBatch` calls, or configure one |
| `hera.operations.retrying` | warn | `operations-retrying` | An operation's attempt failed or timed out and will be retried; carries `channel`, `operationId`, `op`, `attempt`, `nextAttemptAt` and the redacted `reason`, no defect fields |
| `hera.operations.failed` | error | `operations-failed` | An operation settled `failed`: `maxAttempts` spent, a fatal or non-retryable error, or a last attempt that never finished; carries the same fields without `nextAttemptAt`. Fix: resolve the `reason`, then purge the operation and register it again; with `deployVersion` set, deploying the fix also retries one whose budget ran out |
| `hera.operations.renewed` | warn | `operations-renewed` | An operation whose retry budget ran out under another `deployVersion` got a fresh one; carries `channel`, `operationId`, `op`, the new `generation`, `deployVersion` and the last redacted `reason`, no defect fields |
| `hera.operations.renew_failed` | error | `operations-renew-failed` | A wake could not renew the operations another version left exhausted; carries the redacted `reason`, no defect fields. They stay `failed`, and the next wake tries again |
| `hera.alarm.handoff` | warn | `alarm-handoff` | An alarm pass outlived `alarmHandoffMs` and was handed to a later wake; carries `handoffMs` and `wakeAt`, no defect fields. Fix: find the delivery or job that is stuck, and give its call a timeout |
| `hera.purge.after_purge_failed` | error | `purge-after-purge-failed` | `afterPurge()` failed (`reason: "failed"`, with the defect fields) or ran past its 10 seconds (`reason: "timeout"`, with `limitMs` and no defect fields). The storage is gone and the object was reset; whatever the hook tells others was not confirmed. Fix: restore what the hook calls, then purge the object again, which runs the hook again |
| `hera.cache.store_failed` | warn | `cache-store-failed` | `HeraDurableCache.tiered` could not read or write its SQLite tier; carries `namespace`, `operation` (`get` or `set`) and the redacted `reason`, never the key or the value, and no defect fields. The caller still gets the lookup's answer, but the value will not outlive the isolate. Fix: a `schema` that cannot encode what `lookup` answers, a value over the 2 MB row limit, or a purged object (expected once) |
| `hera.socket.frame_refused` | warn | `socket-frame-refused` | `HeraDurableSocket` refused an inbound frame; carries `reason` (`binary`, `oversize`, `not_json`, `unlisted`, `malformed`) and, for a malformed frame of a declared kind, its `frame` name, never what the client sent, and no defect fields. Fix: a client on another version of the frame schemas, or a kind missing from `inbound` |
| `hera.socket.attachment_unreadable` | warn | `socket-attachment-unreadable` | An open socket's attachment did not decode, and the socket was closed `1011`; no defect fields. Expected once per socket after a deploy that changes the attachment schema. Fix: make new attachment fields optional |
| `hera.socket.handler_failed` | error | `socket-handler-failed` | An inbound handler failed or threw, and the socket was closed `1011`; carries the declared `frame` name. Fix: handle the failure in the handler, and answer the client there |
| `hera.socket.errored` | warn | `socket-errored` | A connection ended with an error, passed to `onError`; the client reconnects |

`HeraConfigError` (`status: "invalid"`, `envKey: "LOGFIRE_BASE_URL"`) is thrown by `HeraTelemetry.make`
when a token is set without `sink.baseUrl`.

`HeraJws.signer` and `sign` fail with it too: `unconfigured` when the keyring secret is unset, `invalid` when an
entry is not a P-256 PKCS#8 key ([guide](guides/jws.md#3-errors)). Fix: set the secret to `v<N>:<pkcs8 hex>`.

`HeraJws.rs256JwtSigner` and its `sign` fail the same way: `invalid` when the secret is not an unencrypted RSA private
key PEM of 2048 bits or more ([guide](guides/jws.md#5-rs256-jwts-from-a-pem-herajwsrs256jwtsigner)). Fix: store the
whole PEM file, its `BEGIN` and `END` lines included.

`HeraMac.sign` and `HeraMac.verify` fail with `HeraError` `503 secret_unconfigured` when the key is unset or empty
([guide](guides/workers-and-routes.md#a-token-in-the-url-heramac)). Fix: set the secret the key is read from.

