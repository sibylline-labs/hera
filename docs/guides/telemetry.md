# Telemetry (`HeraTelemetry`, `Hera.worker`, `Hera.entry`)

`HeraTelemetry` (`src/core/telemetry/`, exported from `@sibylline-labs/hera`, `@sibylline-labs/hera/core`
and `@sibylline-labs/hera/telemetry`) traces and logs one invocation at a time (a route request, an
RPC call, a queue batch or a Durable Object alarm pass) and exports it to Logfire as OTLP/JSON on
`${baseUrl}/v1/traces` and `${baseUrl}/v1/logs`. It runs on Effect's own `Tracer` and `Logger`, sets
no OpenTelemetry global, needs no `nodejs_compat`, and posts only inside the invocation's
`waitUntil`: there is no background timer.

```ts
import { createHeraLogger, Hera, HeraTelemetry } from "@sibylline-labs/hera"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"

declare const env: { readonly LOGFIRE_BASE_URL?: string; readonly LOGFIRE_WRITE_TOKEN?: string }

// One per isolate, at module scope. Construction does no I/O.
const telemetry = HeraTelemetry.make({
  service: "inventory-api",
  environment: "prod",
  sink: {
    baseUrl: env.LOGFIRE_BASE_URL, // required whenever a token is set
    token: env.LOGFIRE_WRITE_TOKEN === undefined ? undefined : Redacted.make(env.LOGFIRE_WRITE_TOKEN),
  },
})
const logger = createHeraLogger({ service: "inventory-api" })

const listItems = Hera.publicRoute({
  method: "GET",
  path: "/v1/items",
  handler: () => logger.info("items.listed").pipe(Effect.as({ items: [] })),
})

export default Hera.worker(
  {
    fetch: (request: Request, _env: unknown, ctx: { waitUntil(promise: Promise<unknown>): void }) =>
      listItems(request, { telemetry: { telemetry, waitUntil: (p) => ctx.waitUntil(p) } }),
  },
  { service: "inventory-api" }
)
```

## What exports

| Invocation | Spans and `info` records | `warn` / `error` records |
|---|---|---|
| Healthy, faster than `slowThresholdMs`, not head-sampled | dropped | — |
| Emits a `warn` | dropped | each exported on its own |
| Emits an `error`, ends 5xx, dies, has an error span, or runs longer than `slowThresholdMs` | the whole buffer exports (promotion) | each exported |
| Head-sampled root (`headRate`), or an `internal` parent with sampled=1 | the whole buffer exports | each exported |

A ring holds the newest `maxBufferedSpans` (48) spans and `maxBufferedLogs` (32) `info` records;
`warn`/`error` records are capped at `maxBufferedLogs` too. `debug` never buffers. Defaults:
`headRate` 0.01, `slowThresholdMs` 1,000. Each exported signal (traces, logs) reports
one closed outcome to `onExport`: `sent`, `rejected` for any non-2xx, `unreachable`, or
`unserializable` when its payload threw while it was encoded and nothing was posted. A redirect is
`rejected` and never followed, so set the sink's `baseUrl` to the final host. The report
carries counts, never a body or error text. A signal that fails does not stop the other, and an
`onExport` that throws or rejects is contained.

While an invocation exports, a Hera logger line goes out as an OTLP log record and the logger's
sink (the default console sink or a consumer's own) is skipped, so one line never ships twice. A
logger made with `teeSinkWhenCaptured: true` keeps writing to its sink too.

An `Effect.log` line exports the same way. The Effect loggers already installed around the
invocation, or around the work a `forkInvocation` forks, still receive it:

| Logger in `Logger.CurrentLoggers` | Inside an exporting invocation |
|---|---|
| Your own (`Logger.make`, `Logger.batched`, `Logger.toFile`) | hears every line, unscrubbed, as it does outside |
| One that writes to Effect's `Console` (`Logger.consoleJson`, `consolePretty`, `withConsoleLog(...)`) | its console writes go nowhere, since the line exports |
| Effect's defaults, `defaultLogger` and `tracerLogger` | do not run. `tracerLogger` would copy the line onto the span with its raw cause text |

The program's own `Console.log` still prints. Hera cannot quiet a logger that calls
`globalThis.console` itself, or that flushes a batch to the console in another fiber: leave it out of
the layer when telemetry is configured. A logger you layer inside the handler is yours: it runs
unchanged, and without `mergeWithExisting: true` it replaces the export for the lines under it.

An export names only parents that are exported: a log record's `spanId` and a span's
`parentSpanId` are sent when they name a span the same export carries, or a remote parent whose
caller sampled it. Otherwise the field is left out and the `traceId` stays, so a `warn` exported
without its spans, or a promoted run under an unsampled caller, shows as a root in its trace rather
than an orphan.

## Trace context

`source: "external"` (a route's default `trace`) ignores the caller's `traceparent`: a public caller
can neither choose the trace id nor force `sampled=1`. `"internal"` (a trusted service binding; every
`rpcMethod`) parents under a valid `traceparent` and follows its sampled flag. Without one, the
invocation is a fresh root: it drops any span the calling fiber carries (an outer invocation's), so
its spans start their own trace.

A `traceparent` Hera writes from the fiber (an `rpcClient` call with `propagate: true`, an outbox
row) says sampled (`01`) only when something exports the span it names: a span of a capturing
invocation that sampled it, or a remote parent its caller sampled. Effect's default tracer marks
every span sampled, so a span outside any invocation propagates as `00`.

To read that value yourself, yield `currentTraceparent`: the fiber's span as a `traceparent` string,
or `undefined` outside any span.

A plain-stub door (`runDoor`) reads only its call's last argument as invoke meta, and only that
meta's `traceparent`, as an `internal` source. Its body's `within` grafts the invocation's tracer,
loggers, log capture and span onto effects it runs on a fresh runtime (`Effect.runPromise`,
`runWithTenantCtx`), so a line logged there exports with the door.

### At a public edge

A Worker that forwards requests without running an invocation mints its context with
`resolveEdgeTraceContext`:

```ts
import { resolveEdgeTraceContext, traceparentOf } from "@sibylline-labs/hera/telemetry"

const forward = (request: Request, upstream: { fetch(request: Request): Promise<Response> }) => {
  const trace = resolveEdgeTraceContext({ source: "external", traceparent: request.headers.get("traceparent") })
  const headers = new Headers(request.headers)
  headers.delete("tracestate")
  headers.set("traceparent", traceparentOf(trace))
  return upstream.fetch(new Request(request, { headers }))
}
```

`"external"` never reads the inbound header: the trace id is fresh. `"internal"`, for a trusted
service binding only, keeps a valid parent's trace id and names it in `parent`. In both cases the edge
decides `sampled` itself, by `headRate` (default 0.01), and a malformed parent is a fresh root. That is
the difference from `resolveTraceContext`, which follows a trusted parent's flag. The request id takes
the same `source`: see
[the request id at a public edge](workers-and-routes.md#the-request-id-at-a-public-edge-resolverequestid).

## Stack capture on hot paths

`Hera.fn` records the call site of each call for failure stacks. A hot Durable Object or Worker path can
skip that capture with `captureStackTrace: false` on the curried form; the span and its attributes stay.

```ts
import { Hera } from "@sibylline-labs/hera"

const sum = Hera.fn("Meter.sum", { captureStackTrace: false })(function* (a: number, b: number) {
  return a + b
})
```

## Background work

`forkInvocation(hook, name, effect)` runs work that outlives the response as its own invocation:

```ts
import { createHeraLogger, Hera } from "@sibylline-labs/hera"
import { forkInvocation, type HeraTelemetryHook } from "@sibylline-labs/hera/telemetry"

const logger = createHeraLogger({ service: "inventory-api" })

const reindex = (hook: HeraTelemetryHook) =>
  Hera.fn("Items.reindex")(function* () {
    yield* forkInvocation(hook, "items.reindex", logger.info("items.reindexed"))
    return { accepted: true }
  })()
```

- The fork is an `internal` invocation inside a span of its name, parented to the current span. Under a
  sampled parent it exports in the parent's trace; under an unsampled one its `info` lines are
  dropped, not written to the console. A defect or an interruption promotes it.
- `hook.waitUntil` is called once, before `forkInvocation` returns. Its promise settles after the
  fork's own exports, so nothing calls `waitUntil` after the response.
- The caller never sees the fork's failure. Handle a typed failure inside `effect`.
- The fork keeps the caller's context, so its lines carry the caller's request id. A `Scope` it needs
  must be its own: the caller's closes first.

## Exceptions

A span that dies, fails uncatalogued, or fails with a catalogued status ≥ 500 gets status ERROR, an
`exception` event and `logfire.exception.fingerprint`. A catalogued 4xx records `error.code` only.
A catalogued error's `fields` also export, as `error.field.<key>`, for the failures above and the 4xx alike: at most 8, under identifier keys, and only code-shaped strings (letter words joined by `_ . : -`, at most 48 characters, no word over 20 letters), finite numbers and booleans. A free-text value, a bearer token, a JWT, a hex digest, a UUID or any other opaque id is dropped, so neither an upstream's own words nor a credential reaches a span.

| Member | Does |
|---|---|
| `scrubExceptionStack(stack, name, { rules?, message? })` | line 1 becomes `Name: [REDACTED]`; frames lose URL queries and are scrubbed with Hera's shapes, `GITLEAKS_SHAPES` and `rules`; at most 50 frames |
| `exceptionFingerprint({ type, frames, code? })` | 16-hex hash of the type, frame function names and catalogued code: never the message |
| `describeException(value, rules)` | the exported `{ type, message, stacktrace, fingerprint, code? }`; `message` is `[REDACTED]`, a catalogued `publicMessage`, or (`errorMessages: "scrubbed"`) the scrubbed message |

## Boundaries

| Boundary | Option |
|---|---|
| `Hera.publicRoute` / `authedRoute` / `tenantRoute` / `router` | invoke options `telemetry: { telemetry, waitUntil }`, `trace: "external" \| "internal"` |
| `Hera.rpcMethod` | spec `telemetry: { telemetry, waitUntil: (p) => this.ctx.waitUntil(p) }` |
| `Hera.queueConsumer` | spec `telemetry: telemetry \| (env) => telemetry`; `waitUntil` from the handler's `ctx` |
| `TenantDurableObject` / `KeyedDurableObject` alarms | override `protected telemetry()` |
| A plain-stub Durable Object door (raw value, no envelope) | `this.runDoor(name, callArgs, body)` over `telemetry()`, or `runDoor(hook, …)`; the caller wraps its stub in `propagatingStub(stub, traceparent)` ([guide](durable-objects.md#10-plain-stub-doors-rundoor-propagatingstub)) |
| Your own runner | `HeraTelemetry.run(telemetry, options, effect)`, `HeraTelemetry.scoped`, `HeraTelemetry.layer` |

## Telemetry from a Worker's env

`HeraTelemetry.fromEnv(options)` reads the four env members a deployed Worker carries, so no Worker
writes that mapping itself. Call it once at module scope and pass `env` per invocation:

```ts
import { Hera, HeraTelemetry, type HeraTelemetryEnv } from "@sibylline-labs/hera"
import * as Effect from "effect/Effect"

const telemetry = HeraTelemetry.fromEnv({ service: "inventory-api" })
const ping = Hera.publicRoute({ method: "GET", path: "/v1/ping", handler: () => Effect.succeed({ ok: true }) })

export default Hera.worker(
  {
    fetch: (request: Request, env: HeraTelemetryEnv, ctx: { waitUntil(promise: Promise<unknown>): void }) =>
      ping(request, { telemetry: { telemetry: telemetry(env), waitUntil: (p) => ctx.waitUntil(p) } }),
  },
  { service: "inventory-api" }
)
```

| Env member | Becomes |
|---|---|
| `ENVIRONMENT` | `deployment.environment.name`; unset reads `"local"`. `telemetryEnvironment(env)` answers the same value |
| `CF_VERSION_METADATA.id` | `service.version` |
| `LOGFIRE_BASE_URL` and `LOGFIRE_WRITE_TOKEN` | the sink, only when both are set; the token is held as `Redacted` |

Values are trimmed and a blank one counts as unset. `options` takes everything else `make` takes
(`sampling`, `redaction`, `timeoutMs`). The reader returns the same instance while the values hold, so
the `hera.telemetry.unconfigured` warn is written once per isolate.

A missing or half-set sink, or a `LOGFIRE_BASE_URL` that is `http:` off loopback, never throws where a request is served: the telemetry is unconfigured, the
token is sent nowhere, and the warn is written. With no `ENVIRONMENT` and neither sink value (a local
run) there is no warn either. A deployed Worker must therefore set `ENVIRONMENT`, or a missing sink
goes unreported.

## Configuration and failure

A token without `sink.baseUrl` (or with a blank or slash-only URL) throws `HeraConfigError` at
`make`: a credential is never sent to a default or relative host. No token is not an error: every
invocation is a no-op, loggers keep their console sink, and the first `begin` writes one
`hera.telemetry.unconfigured` warn for that instance.

A `sink.baseUrl` that [`HeraHttp.bearerOrigin`](cli-and-http.md#may-a-bearer-go-here-herahttpbearerorigin)
refuses (`http:` off loopback, say) does not throw at `make`: every export is reported to `onExport` as
`rejected` and nothing is sent, so set `onExport` or use `fromEnv`, which reads it as unconfigured.

## `Hera.worker`

`Hera.worker(handler, { service })` guards a Worker's exported handler so raw exception text never
reaches the runtime (and Cloudflare's log backstop):

- a `fetch` that throws answers `503 internal_unavailable` problem+json and logs `hera.worker.defect`;
- a `queue` or `scheduled` handler that throws logs `hera.worker.defect` and rethrows a fixed-message
  `HeraBoundaryDefect`, so the runtime still retries;
- a promise passed to `ctx.waitUntil` that rejects is caught and logged as
  `hera.worker.wait_until_rejected`.

A Durable Object alarm pass that rejects is logged as `hera.alarm.defect` and rethrown as a
`HeraBoundaryDefect` the same way. Each line carries only `defect_name` and
`exception_fingerprint`.

## Durable Object entries and `Hera.entry`

`Hera.worker` guards the default export only. A `TenantDurableObject`, a `KeyedDurableObject` and a
`Hera.agent` host guard the methods the platform calls on them, with nothing to add. A throw in one
is logged as `hera.entry.defect` (`entrypoint`, `defect_name`, `exception_fingerprint` and the
object's own log fields), then:

| Method | Answer |
|---|---|
| `fetch` | `503 internal_unavailable` problem+json; its `request_id` is on the line too |
| `webSocketMessage`, `webSocketClose`, `webSocketError` | closes the socket `1011` with the reason `internal error` |
| `alarm` | rejects with a `HeraBoundaryDefect`, so the platform retries the alarm |

Declare them as methods. A class field (`fetch = async () => ...`) replaces the guard.

A promise you pass to the object's `ctx.waitUntil` is guarded too. A rejection is caught and logged as
`hera.worker.wait_until_rejected`, the event `Hera.worker` uses, with `entrypoint: "do.waitUntil"` and
the object's own log fields. The `waitUntil` you import from `cloudflare:workers` does not go through
`ctx`, so it is not guarded.

A callback of the object's `ctx.blockConcurrencyWhile` that rejects is logged as `hera.entry.defect`
with `entrypoint: "do.blockConcurrencyWhile"`. The platform still resets the object, and the caller gets
the fixed message ([guide](durable-objects.md#a-blockconcurrencywhile-callback-that-rejects)). A
migration that fails while the object wakes is logged the same way, with `entrypoint: "do.migrations"`.

One path is not guarded: [your own constructor code that throws](durable-objects.md#a-constructor-that-throws).

`Hera.entry(site, run, onDefect?)` is the same guard for what no base class owns, such as a
`WorkerEntrypoint` method that does raw work instead of going through `Hera.rpcMethod`. Without
`onDefect` the caller gets a rejection with a fixed message:

```ts
import { WorkerEntrypoint } from "cloudflare:workers"
import { Hera } from "@sibylline-labs/hera"

declare const applyEvent: (event: { readonly id: string }) => Promise<{ readonly applied: boolean }>

export class Billing extends WorkerEntrypoint {
  applyEvent(event: { readonly id: string }): Promise<{ readonly applied: boolean }> {
    return Hera.entry({ service: "billing", entrypoint: "rpc.applyEvent" }, () => applyEvent(event))
  }
}
```

A public method of a Durable Object that its Worker calls through a plain stub rejects with its own
error too, and takes `Hera.entry` the same way.

`onDefect` answers in place of the rejection; it receives the `HeraBoundaryDefect`, never the raw
value. Pass `logger` to keep your own redaction rules and fields on the line, and `within` inside a
`runDoor` body so the line exports with that door:

```ts
import { Hera } from "@sibylline-labs/hera"

declare const accept: (request: Request) => Promise<Response>

export class Room extends Hera.TenantDurableObject {
  override fetch(request: Request): Promise<Response> {
    return this.runDoor("room.fetch", [], (within) =>
      Hera.entry(
        { service: this.service, entrypoint: "do.fetch", logger: this.logger, within },
        () => accept(request),
        () => new Response("room_unavailable", { status: 503 })
      )
    )
  }
}
```

A defect one guard has logged passes through the next without a second line.
