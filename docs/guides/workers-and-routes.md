# Worker Routes, Routers, Doors, Webhooks, Auth Progression, Typed RPC & Queue Event Flows (`Hera.publicRoute`, `Hera.authedRoute`, `Hera.router`, `Hera.defineEntrypoint`, `HeraWebhook`, `Hera.rpcClient`, `Hera.httpRpcMethod`, `Hera.queueConsumer`, `Hera.queueProducer`, `Hera.queueSend`)

`@sibylline-labs/hera/server` (`@sibylline-labs/hera/routes` and `@sibylline-labs/hera/rpc`) provides HTTP route boundaries, compile-time auth capability gates, Worker-to-Worker RPC adapters and the legacy route door descriptor (`Hera.defineEntrypoint`, [below](#declaring-a-door-heradefineentrypoint)), Cloudflare Queues consumers and declared event flows (`Hera.queueConsumer`, `Hera.queueProducer`, [section 3](#3-queue-consumers-heraqueueconsumer)) with automatic request validation, ambient request and tenant context, and RFC 7807 `application/problem+json` error responses (see [ERRORS.md](../ERRORS.md#2-error-envelope-wire-format)).

---

## 1. HTTP Route Boundaries & Capability Gates (`@sibylline-labs/hera/routes`)

Hera provides two route boundaries, `publicRoute` and `authedRoute`, and a compile-time gate, `tenantRoute`:

| Helper | Mode 1: HTTP Boundary (`spec`) | Mode 2: Compile-Time Capability Gate (`effect` / `fn`) |
|---|---|---|
| `Hera.publicRoute` | Decodes `params`/`query`/`headers`/`body`, provides `HeraCtx` + `HeraPublicCtx`, returns `Response`; rejects `HeraAuthedCtx` and `HeraTenantCtx` in the handler's `R` channel at compile time (while still allowing custom services supplied via `invokeOptions.layer`) | Constrains the handler's `R` channel to `HeraPublicRouteEnv` (rejects `HeraAuthedCtx` / `HeraTenantCtx` at compile time) |
| `Hera.authedRoute` | Verifies auth ([`resolveAuth`](#resolving-the-caller-resolveauth) or invoke options), enforces `scopes` (every entry required), `anyOfScopes` (at least one), and `actorKind` (one kind or an array of kinds), decodes request parts, provides `HeraTenantCtx`, `HeraCtx` and `HeraPublicCtx`, returns `Response`; rejects `HeraAuthedCtx` in the handler's `R` channel at compile time | Constrains the handler's `R` channel to `HeraAuthedRouteEnv` (`HeraPublicCtx` / `HeraTenantCtx`) |
| `Hera.tenantRoute` | None: it has no `spec` form | Constrains the handler's `R` channel to `HeraTenantRouteEnv` (`HeraPublicCtx` / `HeraTenantCtx`) |

### Which Context a Handler Gets

- A `publicRoute` handler gets `HeraPublicCtx` and `HeraCtx`: nobody is identified.
- An `authedRoute` handler gets `HeraTenantCtx`. A request that resolves no tenant is `401`, so the handler never sees a caller without one. Gate its Effects with `tenantRoute`.
- **No route provides `HeraAuthedCtx`** (a caller and organisation, without `db` or `scheduleDomainAlarm`), and an `authedRoute` handler that requires it does not compile, even with `HeraAuthedCtx.layer(...)` as the invoke option `layer`: read the same ids from `HeraTenantCtx` or the handler's `ctx` argument. `HeraAuthedCtx.layer(...)` is for Effects you run yourself.

An `authedRoute` handler receives a `HeraAuthedRouteContext`: `request`, `requestId`, `heraCtx`, `params`, `query`, `headers`, `body`, `tenant`, `orgId`, `verifiedOrg`, `actorId`, `actorKind`, and `scopes`. `verifiedOrg` is the proof of `orgId` that a `Hera.createWorker` `dispatch` takes ([guide](v1-boundaries.md#6-a-worker-from-its-pragmats-heracreateworker)).

### Defining Public and Authenticated Routes

```ts
import * as Schema from "effect/Schema";
import {
  Hera,
  HeraError,
  HeraSchema,
  HeraTenantCtx,
  OrgId,
} from "@sibylline-labs/hera";

export const HealthRoute = Hera.publicRoute({
  method: "GET",
  path: "/healthz",
  service: "billing",
  handler: ({ requestId }) =>
    Hera.fn("Health.check")(function* () {
      return { ok: true, requestId };
    })(),
});

export const CreateSubscriptionRoute = Hera.authedRoute({
  method: "POST",
  path: "/v1/orgs/:orgId/subscriptions",
  service: "billing",
  scopes: ["subscriptions:write"],
  actorKind: ["user", "service"],
  params: Schema.Struct({ orgId: OrgId }),
  body: Schema.Struct({
    plan: HeraSchema.ServiceName,
  }),
  handler: ({ params, body }) =>
    Hera.fn("Subscriptions.create")(function* () {
      const ctx = yield* HeraTenantCtx.current;
      if (params.orgId !== ctx.orgId) {
        return yield* HeraError.unauthorized("Organization context mismatch", {
          code: "org_mismatch",
        });
      }
      yield* ctx.logger.info("subscription.created", { plan: body.plan });
      return { orgId: ctx.orgId, plan: body.plan };
    })(),
});
```

### Resolving the Caller (`resolveAuth`)

`resolveAuth` says who is calling. Its type, `HeraAuthResolver`, is exported from `@sibylline-labs/hera/routes`:

```ts no-check
type HeraAuthResolver = (request: Request, ctx: HeraCtxShape) =>
  | HeraTenantCtxShape | null | undefined
  | Promise<HeraTenantCtxShape | null | undefined>
  | Effect.Effect<HeraTenantCtxShape | null | undefined, HeraError | AnyHeraDefinedError>;
```

`ctx` carries the `requestId` and `service` of the call. The answer is the caller's tenant: `requestId`,
`service`, `orgId` and `actorId` (an `Option`), with optional `actorKind`, `scopes`, `db`, `logger`,
`scheduleDomainAlarm` and `now`. `null` or `undefined` answers `401 unauthorized`, and a failed Effect
answers its own error. A `tenant` in the invoke options wins over `resolveAuth`; with neither, the route
takes an ambient `HeraTenantCtx`.

```ts
import * as Option from "effect/Option";
import { ActorId, decodeUnknownSync, OrgId } from "@sibylline-labs/hera/schema";
import type { HeraAuthResolver } from "@sibylline-labs/hera/routes";

// Your own check of the credential: a signature, a session lookup.
declare const verifyToken: (
  authorization: string | null,
) => Promise<{ readonly org: string; readonly actor: string } | null>;

export const resolveAuth: HeraAuthResolver = async (request, base) => {
  const claims = await verifyToken(request.headers.get("authorization"));
  if (claims === null) return null;
  return {
    requestId: base.requestId,
    service: base.service,
    orgId: decodeUnknownSync(OrgId)(claims.org),
    actorId: Option.some(decodeUnknownSync(ActorId)(claims.actor)),
    actorKind: "user",
    scopes: ["subscriptions:write"],
  };
};
```

A service binding's RPC call can be returned as it is, with or without `async`:

```ts
import { Hera } from "@sibylline-labs/hera";
import type { HeraTenantCtxShape } from "@sibylline-labs/hera/context";
import * as Effect from "effect/Effect";

interface Env {
  readonly AUTH: { resolve(authorization: string | null): Promise<HeraTenantCtxShape | null> };
}

export const whoami = (env: Env) =>
  Hera.authedRoute({
    method: "GET",
    path: "/v1/whoami",
    resolveAuth: (request) => env.AUTH.resolve(request.headers.get("authorization")),
    handler: ({ orgId }) => Effect.succeed({ orgId }),
  });
```

A promise that rejects answers `401 unauthorized`, unless its reason is a Hera error, which is
answered as itself.

### Authority-Guarded Routes (`authority`)

A route that performs a privileged act declares `authority` on `Hera.authedRoute`. After tenant auth and request decoding, Hera asks the `HeraAuthorityVerifier` port (`@sibylline-labs/hera/authority`) before the handler runs, and the handler receives a second parameter, `HeraAuthorityCtx<V>`, typed by the declared verb. It is the route twin of `HeraCli.verb`'s `authority` ([guide](cli-and-http.md#authority-guarded-verbs-authority)).

- `verb`: the authority verb, by convention `"domain:action"`. Hera does not parse it; the verifier does.
- `credential(ctx)`: reads the caller's act-scoped bearer from the decoded request (a header, a body field). It is wrapped in `Redacted` and never rendered. `undefined` or empty refuses `403` with slug `authority-credential-missing`, and the verifier is not called.
- `params(ctx)`: optional string params the verifier matches against the grant (default `{}`).
- `verifier`: a `Layer<HeraAuthorityVerifier, HeraError>`, provided only to the one `verify` call. The request's `command` is the route's operation name.

A `HeraAuthorityRefusal` renders `403` `application/problem+json` with `code: "forbidden"` and the verifier's code as `slug`, plus its `what` / `fix`. A verifier transport failure (`HeraHttpError`, `RateLimitedError`), a failure outside the error catalogue, or a layer error whose `code` holds a credential renders a retryable `503 service_unavailable` with slug `authority-verifier-unavailable`, `retryable: true` (and `retry_after` from a rate limit) and no verifier text. A verifier layer that fails to build with any other `HeraError` renders its own code. When any part of the authority step throws (the `credential` or `params` reader, the verifier, its layer), the route dies with `HeraAuthorityVerifierDefect`, so the closed `503` and the `onDefect` log name that class and nothing that was thrown. On every path Hera cuts the exact credential from the rendered text first, then any other credential shape (a `Bearer` token, `sib_` / `sk_` keys, the gitleaks shapes), walking fields and their keys without a JSON round trip; a slug that holds either becomes `authority-refused`. The error carries no `cause` or `issues`, and the handler never runs. The slugs are in [ERRORS.md](../ERRORS.md#authority-guarded-route-slugs-heraauthedroute-authority).

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera } from "@sibylline-labs/hera";
import { HeraAuthorityVerifier } from "@sibylline-labs/hera/authority";

declare const verifier: HeraAuthorityVerifier["Service"];

export const skipGate = Hera.authedRoute({
  name: "Gates.skip",
  method: "POST",
  path: "/v1/gates/:gate/skip",
  params: Schema.Struct({ gate: Schema.String }),
  authority: {
    verb: "gate:skip",
    credential: ({ request }) => request.headers.get("x-grant") ?? undefined,
    params: ({ params }) => ({ gate: params.gate }),
    verifier: HeraAuthorityVerifier.layer(verifier),
  },
  handler: ({ params }, authority) =>
    // authority: HeraAuthorityCtx<"gate:skip">; authority.credential stays Redacted
    Effect.succeed({ gate: params.gate, grant: authority.grant.id }),
});
```

A route without `authority` keeps a one-parameter handler: a handler that asks for the ctx there does not compile, nor does a handler typed for another verb. No barrel or subpath exports the ctx constructor, so an object literal cannot stand in for a grant.

### Capping and Decoding the Request Body (`maxBodyBytes`, `bodyFormat`)

Both spec builders take two optional body options. Leaving both out keeps the default read: the
whole body, parsed as JSON whatever its `content-type`.

- **`maxBodyBytes`** (a positive integer; anything else throws when the route is built). A declared
  `content-length` over the cap is refused before a byte is read, and the body is then read only
  up to the cap, so a body with no length, or a false one, costs at most the cap in memory. Over
  the cap is `413 payload_too_large` problem+json, before the `body` schema or the handler runs.
  The streamed check is the real bound: workerd may not expose `content-length` at all, so a
  streamed overrun is refused at the body read, after `params`, `query` and `headers` decode. The cap
  applies only to a route with a `body` schema, since that is the only body Hera reads; a handler
  that gates before reading, or maps its own wire error, calls the same reader itself with
  [`HeraHttp.readBody`](cli-and-http.md#reading-a-capped-request-body-in-a-handler-herahttpreadbody).
- **`bodyFormat: "json-or-form"`** decodes an `application/x-www-form-urlencoded` body (media type
  parameters such as `; charset=UTF-8` ignored) as a flat string record, repeated keys last-wins,
  and runs it through the same `body` schema; any other `content-type` is parsed as JSON. A route
  that does not opt in answers a form body `400 invalid_json`.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera } from "@sibylline-labs/hera";

// RFC 8628 §3.4 device access token request: form-encoded, capped at 4 KiB.
export const DeviceTokenRoute = Hera.publicRoute({
  method: "POST",
  path: "/device/token",
  maxBodyBytes: 4096,
  bodyFormat: "json-or-form",
  body: Schema.Struct({
    grant_type: Schema.Literal("urn:ietf:params:oauth:grant-type:device_code"),
    device_code: Schema.NonEmptyString,
    client_id: Schema.NonEmptyString,
  }),
  handler: ({ body }) => Effect.succeed({ device_code: body.device_code }),
});
```

### Refusing Undeclared Query Parameters (`strictQuery`)

By default a route's `query` schema strips a parameter it does not declare, so a client that mistypes a
filter (`?pr=7` for `?state=…`) gets the unfiltered answer with a `200`. Set `strictQuery: true` on
`Hera.publicRoute` or `Hera.authedRoute` and an undeclared parameter is
`400 invalid_query` problem+json before the handler runs. Declared parameters decode as before, and a
repeated key still arrives as an array and fails a `Schema.String` field.

- With no `query` schema, a strict route accepts no parameter at all.
- `__proto__` is a parameter like any other: it is refused here, and on a route without a schema the handler sees it as an own key.
- The `issues` carry a structural `$key` path only: neither the parameter's name nor its value is echoed.
- A route that does not set the option strips as before.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera } from "@sibylline-labs/hera";

export const ListAsks = Hera.authedRoute({
  method: "GET",
  path: "/asks",
  strictQuery: true,
  query: Schema.Struct({ state: Schema.optionalKey(Schema.String) }),
  handler: ({ query }) => Effect.succeed({ state: query.state }),
});
```

### Automatic Boundary Guarantees

1. **Method & Schema Enforcement**: Wrong HTTP methods return `405 method_not_allowed` with `Allow: <METHOD>` (RFC 9110 §15.5.6). Invalid `params`, `query`, `headers`, or JSON `body` return `400` (`invalid_path_params`, `invalid_query`, `invalid_headers`, `invalid_request_body`, or `invalid_json`) with value-stripped `issues`. On a route with `maxBodyBytes`, a declared over-cap `content-length` is `413 payload_too_large` before any of these decodes; a streamed overrun is `413` at the body read, after `params`, `query` and `headers`.
2. **Auth, Scope & Principal Enforcement**: A request with no resolvable tenant returns `401 unauthorized`; missing scopes return `403 scope_denied`; disallowed actor kinds return `403 actor_kind_denied`.
3. **Closed 503 Defect Catch**: Any uncaught defect (`Cause.die`) is logged with `extractSafeDefectName` and returns `503 internal_unavailable` as problem details (`application/problem+json`) with `X-Request-Id`. The `hera.boundary.defect` line carries the `request_id` the handler saw, and for an `authedRoute` the accepted tenant's `org_id` and `service`, whether the tenant came from `invokeOptions.tenant`, `resolveAuth` or an ambient `HeraTenantCtx` layer (a `publicRoute` logs `org_id` when its `heraCtx.orgId` is `Some`). `onDefect` (`invokeOptions?.onDefect ?? spec.onDefect`, including via `Hera.router`) runs inside the calling fiber before the route span and context layers exit (including on synchronous handler throws, `resolveAuth` / `authority` defects, and invoke `layer` construction defects), so a `.sync` log line written from `onDefect` carries `request_id`, `org_id`, `actor_id`, `trace_id` and `span_id` (and exports through `HeraTelemetry` when `telemetry` is set); a throw inside `onDefect` is trapped so the boundary still returns `503 internal_unavailable`.

### The Request Id at a Public Edge (`resolveRequestId`)

A route runs under the request id of the `tenant` or `heraCtx` in its invoke options, else a valid
`x-request-id` header, else a fresh `req_<ULID>`. At a public edge that header is the outside
caller's choice. `resolveRequestId(request, override?, source?)` with `"external"` never reads it, so
mint the id there and pass it in:

```ts
import { type HeraRoute, resolveRequestId } from "@sibylline-labs/hera/routes";

export const edge = (route: HeraRoute) => (request: Request) =>
  route(request, { heraCtx: { requestId: resolveRequestId(request, undefined, "external") } });
```

`"internal"`, for a trusted service binding, and no `source` at all both adopt a valid header. A valid
`override` is used whatever the source.

### Success Replies: Envelope or Raw

A handler's plain return value is wrapped as `{ ok: true, data: value, request_id }` (an object value's own keys are also spread at the top level), with the spec's `status` (default `200`) and `cache-control: no-store`.

A wire contract that a client parses as the bare value (RFC 8628 device-token replies, OAuth and session replies, a published CLI) returns `HeraHttp.raw(value, { status?, cacheControl? })` instead. The body is exactly `JSON.stringify(value)` as `application/json`; `status` is a body-carrying 2xx (`200 | 201 | 202 | 203`, default `200`); `cache-control` is `no-store` unless `cacheControl` says otherwise. The boundary passes the `Response` through and adds `x-request-id`.

A streamed reply returns `HeraHttp.sse(source, options)`, a `200 text/event-stream` body with data frames, idle keepalives, an optional sentinel and a static error frame; the boundary passes it through the same way ([guide](cli-and-http.md#server-sent-events-herahttpsse)).

#### Streaming from a Public Door

`Hera.publicRoute`, `Hera.router` and a `Hera.createWorker` door pass a `Response` body on without reading it, so each chunk reaches the client as the handler writes it. The status and `content-type` stay as you set them; the boundary adds `x-request-id`, and `cache-control: no-store` when you set none. Which reply to return depends on what is on the other side:

| The caller | Return |
|---|---|
| A client over HTTP: a `"public"` door behind a route (SSE, a long download) | the streaming `Response`: `HeraHttp.sse(...)`, a [`HeraHttp.stream`](cli-and-http.md#streaming-replies-herahttpstream) reply, or `new Response(readable)` |
| Another Worker over a service binding's RPC | an `HttpRpcReply` from [`Hera.httpRpcMethod`](#http-over-rpc-herahttprpcmethod-herahttprpcclient). It holds the whole body, so it cannot stream, and an endless body never answers. A raw streaming `Response` over RPC meets [cloudflare/workerd#8674](https://github.com/cloudflare/workerd/issues/8674) |

On Workers a client that disconnects does not cancel the body. It aborts `request.signal`, and only with the `enable_request_signal` compatibility flag: pass that signal as `disconnect` to `HeraHttp.sse` or `signal` to `HeraHttp.stream`, so the upstream work stops too.

So serve a stream from the Worker that holds the public door. A failure after the headers are out cannot become problem+json: the client sees the body break off, or `HeraHttp.sse`'s error frame.

A handler that upgrades a connection returns the `Response` the runtime gave it (status `101`, or a non-null `webSocket`), and the boundary passes that exact object through: no `cache-control` and no `x-request-id` is added, because rebuilding it would drop the socket and workerd forbids changing an upgrade's headers. The request id still reaches the boundary's logs and span. `test/workerd/route-upgrade.test.ts` observes the handshake and frames both ways through `Hera.publicRoute` on workerd.

Failures are unchanged: a `HeraError` from the same handler still answers problem+json ([ERRORS.md](../ERRORS.md#2-error-envelope-wire-format)).

```ts
import * as Effect from "effect/Effect";
import { Hera, HeraHttp } from "@sibylline-labs/hera";

export const DeviceCodeRoute = Hera.publicRoute({
  method: "POST",
  path: "/v1/device/code",
  service: "gateway",
  handler: () =>
    Effect.succeed(
      HeraHttp.raw(
        { device_code: "dc_123", user_code: "WDJB-MJHT", expires_in: 900, interval: 5 },
        { status: 200 }
      )
    ),
});
```

### Routing a Route Table (`Hera.router`)

`Hera.router(routes, { prefix?, notFound?, methodNotAllowed?, door? })` turns a table of `HeraRoute`s into one `(request, opts?) => Promise<Response>`. It matches each route's `method` and `path` (literal segments and `:param` or OpenAPI-form `{param}` segments, same segment count; a route `path` of `""` has zero segments, so under a `prefix` it is the prefix itself, while a path that is not `""` or `/`-rooted, or holds `//`, throws a `TypeError` naming the route at build), calls the first match in table order with `opts` plus the extracted `params`, and answers:

- an unmatched path with `404 route_not_found` as `application/problem+json`;
- a matched path whose routes take other methods with `405 method_not_allowed` and an `Allow` header listing them in table order.

The path test is exported on its own as `matchRoutePath(pattern, pathname)`. It ignores an optional single trailing `/` on either side (`"/v1/yaks/1/"` matches `"/v1/yaks/:id"`, `"/"` matches `"/"`) and rejects any path or pattern containing repeated slashes (`//`). A route with no `method` takes any method. A route with no `path` throws when the router is built. List a literal path before a `:param` path it overlaps (`/yaks/config` before `/yaks/:key`). `opts` passes straight through, so a ProductRpc `handle(request, ctx)` can map the gateway's ctx to a `HeraTenantCtxShape` and dispatch `authedRoute`s whose handlers are `Hera.tenantRoute`-gated. When the caller has no request id of its own, `resolveRequestId(request)` gives the one the boundary would use (a valid `x-request-id` or `cf-ray`, else a fresh `req_<ULID>`):

```ts
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Hera, HeraTenantCtx, OrgId, RequestId } from "@sibylline-labs/hera";

const YakStatusRoute = Hera.authedRoute({
  method: "GET",
  path: "/yaks/status",
  service: "yak",
  scopes: ["yak:read"],
  handler: () =>
    Hera.tenantRoute(
      Hera.fn("Yaks.status")(function* () {
        const tenant = yield* HeraTenantCtx;
        return { orgId: tenant.orgId };
      })()
    ),
});

const YakReceiptRoute = Hera.authedRoute({
  method: "GET",
  path: "/yaks/receipts/:key",
  service: "yak",
  params: Schema.Struct({ key: Schema.NonEmptyString }),
  handler: ({ params }) => Hera.tenantRoute(Effect.succeed({ key: params.key })),
});

const yakRoutes = Hera.router([YakStatusRoute, YakReceiptRoute], { prefix: "/v1" });

interface GatewayCtx {
  readonly orgId: string;
  readonly requestId: string;
  readonly scopes: ReadonlyArray<string>;
}

export const handle = (request: Request, ctx: GatewayCtx): Promise<Response> =>
  yakRoutes(request, {
    tenant: {
      orgId: Schema.decodeUnknownSync(OrgId)(ctx.orgId),
      requestId: Schema.decodeUnknownSync(RequestId)(ctx.requestId),
      actorId: Option.none(),
      service: "yak",
      scopes: ctx.scopes,
    },
  });
```

### Gateway Prefix Rows (`Hera.prefixRouter`)

`Hera.prefixRouter(rows)` is the gateway shape: each row names a `prefix`, the service `binding` it forwards to, and an `access` map from HTTP method to the access level the gateway verifies (extra fields such as `product` ride along). Matching is longest-prefix on a segment boundary with repeated slashes (`//`) rejected as `NotFound`, so `/v1/yaks` matches `/v1/yaks` and `/v1/yaks/config` and never `/v1/yaksx` or `/v1/yaks//config` (a non-canonical `//` path never falls back from a stricter child prefix to a broader parent row). A method the row's `access` does not name (checked with `Object.hasOwn`) is `405` with `Allow` in the map's key order, never a default access. A prefix ending in `/`, or listed twice, throws when the router is built.

The longest-prefix test is exported on its own as `matchPrefixRoute(pathname, rows)`. `match(request)` returns `Matched` (with `route` and `access`), `MethodNotAllowed` (with `allow`) or `NotFound`, with no I/O. `handle(request, forward)` answers the two refusals as problem+json and calls `forward({ request, route, access })` for a match, so verify-once and the binding call stay in the gateway:

```ts
import { Hera } from "@sibylline-labs/hera";

const gateway = Hera.prefixRouter([
  { prefix: "/v1/yaks", product: "yak", binding: "YAK", access: { POST: "write", PUT: "write", GET: "read" } },
  { prefix: "/v1/gates", product: "linear-proxy", binding: "GATES", access: { POST: "write", GET: "read" } },
] as const);

declare const verifyAndForward: (
  request: Request,
  binding: "YAK" | "GATES",
  access: "write" | "read"
) => Promise<Response>;

export const fetchGateway = (request: Request): Promise<Response> =>
  gateway.handle(request, ({ route, access }) => verifyAndForward(request, route.binding, access));
```

### A Portal's Pass-Through to Another Worker (`Hera.bffPassthrough`)

A TanStack Start portal keeps the session cookie on its own host and asks another Worker over a service binding. `Hera.bffPassthrough` is that hop. Each method answers the upstream `Response` as it came: status, body, `Location` and every `Set-Cookie`.

```ts
import { type BffFetcher, Hera } from "@sibylline-labs/hera";

declare const env: { readonly ACCOUNTS?: BffFetcher }; // `import { env } from "cloudflare:workers"`

const accounts = () =>
  Hera.bffPassthrough({
    service: "acme-portal",
    binding: env.ACCOUNTS,
    origin: "https://acme-accounts",
    forwardHeaders: ["cookie", "origin", "user-agent", "sec-fetch-site"],
    code: "accounts_unavailable",
  });

// A server function: one JSON call, with the browser's headers read through the allow-list.
export const createKey = (incoming: Headers, name: string): Promise<Response> =>
  accounts().send({ method: "POST", path: "/v1/keys", incoming, body: { name }, route: "/v1/keys" });

// The `/api/auth/$` server route: the browser's own request, body stream included.
export const authHandler = ({ request }: { request: Request }): Promise<Response> =>
  accounts().forward(request, { route: "/api/auth/*" });
```

- **Headers.** Only the browser headers in `forwardHeaders` cross (default `cookie` and `origin`). `send` leaves the browser's `origin` off a `GET` or `HEAD`; `forward` keeps it. `forward` also carries `content-type` and `content-encoding` when there is a body. Your own `headers` always cross and win over the browser's: use them for a filtered cookie, a request id, a `traceparent` or the client's address.
- **Body.** `send` writes `body` as JSON, and sends a string as it is. `forward` streams the browser's bytes.
- **Redirects** are never followed, so a sign-in `302` reaches the browser with its cookies.
- **Failure.** With no binding, a rejected call, or a request that cannot be built, the answer is `503` problem+json with your `code`. Set `unboundCode` to tell a missing binding apart. The call is tried once and neither method rejects. A rejected call may still have reached the upstream, so retry a write only when it is safe to repeat.
- **Logs.** A failure writes `hera.bff.failed` with the error's name, the code and the method; an upstream 5xx writes `hera.bff.upstream_error` with its status and is returned unchanged ([slugs](../ERRORS.md#5-telemetry-and-worker-guard-events-srccoretelemetry-srcserverworker)). The path is never written, because an auth path can hold a reset token: pass a fixed `route` label instead. A `logger` with an event registry lists both events.

The pass-through reads no session and checks no `Origin`. A raw `/api/auth/*` route sits outside TanStack Start's own CSRF check, so the upstream must check `Origin`.

Use [`bffClient`](v1-boundaries.md#5-outbound-clients-defineclient-cast-free-bffclient-rpcboundary-queueclient) instead when the portal wants a decoded value: it reads the body into a `BffResult` and drops the reply's headers.

### Declaring a Door (`Hera.defineEntrypoint`)

> **For new code, declare doors with `defineDoor`**: in a service's `pragma.ts`, imported from
> `@sibylline-labs/pragma` ([guide](v1-boundaries.md#6-a-worker-from-its-pragmats-heracreateworker)), or from
> `@sibylline-labs/hera/v1` where there is no `pragma.ts` ([guide](v1-boundaries.md#4-inbound-doors-definedoor-doorrouter-queuedoor)).
> `Hera.defineEntrypoint` is the legacy descriptor, documented here for code that already uses it. Pragma 2.0 does
> not read it. `Hera.router`'s `door` option takes only this legacy descriptor.
>
> The `srn:entrypoint:`, `srn:service:` and `srn:contract:` forms in this section are legacy Pragma 0.x SRNs. The
> current forms are `srn:door:<service>/<door>` and `srn:svc:<service>`
> ([SRN grammar](v1-boundaries.md#1-flat-8-scheme-srn-grammar-srnwire--srnobjhttpraw1)).

A door is one way into a Worker from outside: a public API, a vendor webhook, an OAuth callback, a service binding. `Hera.defineEntrypoint({ door, exposure?, auth, principals, impact_floor?, calls? })` states, next to the code that serves it, how the door checks its caller and who may call it. It returns a frozen copy of the descriptor, with its literal types kept.

| Field | Values |
|---|---|
| `door` | the door's name, `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/` |
| `exposure` | `"public"`, `"webhook"` or `"binding"`; omit it when the Worker's `cloudflare.config.ts` already derives it |
| `auth` | one or more `{ kind, gate?, verified_by?, because? }`; `kind` is `bearer`, `session-cookie`, `webhook-hmac`, `oauth-callback`, `delegated` or `none` |
| `principals` | `anonymous`, `user`, `admin`, `service`, `vendor`, `operator` |
| `impact_floor` | `"U0"` to `"U3"` |
| `calls` | the services or SRNs the door hands requests to |

Attach the descriptor where the door is served: `door` on `Hera.router`'s options, or `Hera.prefixRouter(rows, { door })`. Both routers carry it back as `.door` (`undefined` when none was given) and change nothing else about dispatch. A door served by a per-request closure, such as a `fetch` handler that builds its routes inside the request, has no options object to hang it on, so declare it as a module-level `const` instead:

```ts
import * as Effect from "effect/Effect";
import { Hera } from "@sibylline-labs/hera";

const HealthRoute = Hera.publicRoute({
  method: "GET",
  path: "/healthz",
  service: "billing",
  handler: () => Effect.succeed({ ok: true }),
});

export const api = Hera.router([HealthRoute], {
  prefix: "/v1",
  door: Hera.defineEntrypoint({
    door: "api",
    auth: [{ kind: "bearer", gate: "srn:contract:billing/object/token" }],
    principals: ["user", "admin"],
  }),
});

export const edge = Hera.prefixRouter([{ prefix: "/v1/billing", binding: "BILLING", access: { GET: "read" } }], {
  door: Hera.defineEntrypoint({
    door: "edge",
    auth: [{ kind: "session-cookie" }],
    principals: ["user"],
    calls: ["srn:service:billing"],
  }),
});

// The webhook route is built per request, so its door is a module-level const.
export const webhookGithub = Hera.defineEntrypoint({
  door: "webhook-github",
  exposure: "webhook",
  auth: [{ kind: "webhook-hmac" }],
  principals: ["vendor"],
});
```

Pragma 0.x (`@sibylline-labs/pragma` `0.8.0` and earlier) reads these calls statically, by the callee name `defineEntrypoint`, so the descriptor needs no pragma comment. Each one becomes an `srn:entrypoint:<service>/<door>` node in the graph, where `<service>` is the service whose discover paths own the file, and pragma runs its auth gates over it: a door must state `auth` and `principals`, a `none` door needs a `because` and must admit `anonymous`, a `delegated` door names a `verified_by` service that terminates auth concretely, and a Worker its `cloudflare.config.ts` exposes publicly must declare at least one door. Pragma never evaluates code, so every value must be a string literal, an array or a nested object literal; a spread, a variable or a computed value is reported unreadable.

### Verifying Signed Webhooks (`HeraWebhook.verifyHmac`)

A webhook delivery carries no bearer token: its credential is an HMAC over the raw body. `HeraWebhook.verifyHmac(options)` builds a verifier once per provider, and `verifier(request)` is an `Effect` that succeeds with the body bytes or fails with `HeraError`:

- **Signature.** `header` names the signature header; `algo` (`"SHA-256"` default, `"SHA-384"`, `"SHA-512"`), `encoding` (`"hex"` default or `"base64"`) and an exact `prefix` (e.g. `"sha256="`) describe its value. The value must decode to exactly the digest length before any key is imported, and digests are compared only by `crypto.subtle.verify` (constant time).
- **Keys and rotation.** `secret` is one secret or a list (current first, then previous), each a `string`, `Redacted<string>`, `Keyring` or `Redacted<Keyring>`. Every key is verified and any match passes, so a rollover keeps the old key in the list until senders stop using it. A string loses one trailing line ending (`HeraConfig.stripTrailingNewline`); an empty one is unset and skipped. A keyring contributes every entry's bytes.
- **Timestamp.** `timestamp` is optional. `{ read, unit?, toleranceMs }` reads it from the signed body (Linear's `webhookTimestamp`), and `read` runs only after the signature verifies. `{ header, payload, unit?, toleranceMs }` reads decimal digits from a header, and the HMAC is verified over `payload(timestamp, body)`, the bytes the sender signs (Slack: `` (ts, body) => concat(`v0:${ts}:`, body) ``). A header timestamp outside the HMAC could be rewritten, letting a captured delivery replay forever, so `payload` is required: it is part of the type, and the verifier throws at construction without it. A timestamp outside `toleranceMs` of the Effect `Clock`, either way, or one that is absent or not finite, is refused.
- **Combined header (`parse`).** A provider that puts the timestamp and several signatures in one header (Stripe's `t=…,v1=…,v1=…`) sets `parse(value)`, returning `{ timestamp?, signatures }` or `undefined`. Each signature is decoded with `encoding` and `prefix` and undecodable ones are dropped; `undefined`, no usable signature, or more than 8 is `malformed_signature`, before any key is imported. The third timestamp arm, `{ signed: true, payload, unit?, toleranceMs }`, takes the timestamp `parse` returned (absent is `missing_timestamp`) and verifies the HMAC over `payload(timestamp, body)`; it throws at construction without `parse`. Every key is verified against every candidate with no early exit, and any match admits.
- **Stripe.** `HeraWebhook.stripe({ secret, toleranceMs = 300_000, maxBytes? })` is the preset: header `stripe-signature`, `t` kept only when it appears exactly once, every `v1` a candidate (other schemes ignored), signed bytes `${t}.${body}`, seconds, hex, SHA-256. A rotation header carries one `v1` per active secret, so it verifies under either secret alone.
- **Body cap.** `maxBytes` (default 64 KiB) is checked against a declared `content-length` and then while streaming, before any HMAC: over it is `413 payload_too_large`.
- **One refusal.** Every other refusal is `401 invalid_signature` with the same detail, so the response does not say which check failed. The reason (`unconfigured`, `missing_signature`, `malformed_signature`, `bad_signature`, `missing_timestamp`, `stale`, `too_large`) is the error's `cause`, read with `HeraWebhook.refusalReason(error)` for the caller's own log line. It never carries a secret, signature or body byte, and the verifier logs nothing.
- **Body consumed.** The verifier reads `request.body`, so the returned bytes are the caller's only copy.

```ts
import * as Effect from "effect/Effect";
import { Hera, HeraError, HeraWebhook } from "@sibylline-labs/hera";

declare const env: { LINEAR_WEBHOOK_SECRET?: string; LINEAR_WEBHOOK_SECRET_PREVIOUS?: string };

const verifyLinear = HeraWebhook.verifyHmac({
  secret: [env.LINEAR_WEBHOOK_SECRET ?? "", env.LINEAR_WEBHOOK_SECRET_PREVIOUS ?? ""],
  header: "linear-signature",
  timestamp: {
    read: (body) => {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      const ts = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "webhookTimestamp") : undefined;
      return typeof ts === "number" ? ts : undefined;
    },
    toleranceMs: 60_000,
  },
});

export const receiveLinear = Hera.fn("Gateway.linearWebhook")(function* (request: Request) {
  const body = yield* verifyLinear(request).pipe(
    Effect.tapError((error: HeraError) =>
      Effect.logWarning("gateway.webhook_rejected", { reason: HeraWebhook.refusalReason(error) })
    )
  );
  return body.byteLength;
});
```

A Stripe endpoint is the preset:

```ts
import { HeraWebhook } from "@sibylline-labs/hera";

declare const env: { STRIPE_WEBHOOK_SECRET?: string };

export const verifyStripe = HeraWebhook.stripe({ secret: env.STRIPE_WEBHOOK_SECRET ?? "" });
```

---

### Hashing and Comparing a Stored Token (`sha256Hex`, `constantTimeEqual`)

`sha256Hex(data)` (`src/core/crypto/`, exported from `@sibylline-labs/hera` and `@sibylline-labs/hera/core`) answers the lowercase hex SHA-256 of a string's UTF-8 bytes, or of a `Uint8Array`. Store the hash of a random token, never the token. It is not for passwords, which need a slow hash.

`constantTimeEqual(a, b)` is `===` for two secrets: its time depends on their lengths, not on where they first differ. Unequal lengths answer `false`. It is case-sensitive, and it does not check that either side is set, so refuse an unset secret first: two empty strings are equal.

```ts
import { constantTimeEqual, sha256Hex } from "@sibylline-labs/hera/core";

export async function isDeployToken(presented: string, storedHash: string | undefined): Promise<boolean> {
  if (storedHash === undefined || storedHash === "") return false;
  return constantTimeEqual(await sha256Hex(presented), storedHash);
}
```

A signed webhook needs neither: `HeraWebhook.verifyHmac` compares inside WebCrypto.

### A Token in the URL (`HeraMac`)

Some senders can neither sign a body nor add a header, so the URL you give them is their only credential. `HeraMac` (`src/core/crypto/`, exported from `@sibylline-labs/hera` and `@sibylline-labs/hera/core`) makes and checks the token in it: an HMAC-SHA-256 over a message you build, as 43 characters of unpadded base64url.

- **`HeraMac.sign(key, message)`** answers the token. `key` is a `string`, a `Keyring`, or either one `Redacted`, read as `HeraWebhook` reads one `secret`: a string loses one trailing line ending, and an empty one is unset. A keyring signs under its current version. `message` is a string, signed as its UTF-8 bytes, or a `Uint8Array`.
- **`HeraMac.verify(key, message, token)`** answers `true` or `false`. The digests are compared only by `crypto.subtle.verify`, in constant time. A token under any version of a keyring passes, so an old URL works until you drop its key. A cut, padded or respelled token is refused before any crypto runs.
- **An unset key** fails both with `503 secret_unconfigured`, so a missing secret never signs and never looks like a wrong token.

```ts
import type * as Redacted from "effect/Redacted";
import { Hera, HeraError, HeraMac, type Keyring } from "@sibylline-labs/hera";

type HookKeys = Redacted.Redacted<Keyring>;

const hookMessage = (orgId: string, generation: number) => `alert-hook@1:${orgId}:${generation}`;

export const hookPath = Hera.fn("Hooks.path")(function* (keys: HookKeys, orgId: string, generation: number) {
  const token = yield* HeraMac.sign(keys, hookMessage(orgId, generation));
  return `/v1/hooks/${orgId}/${token}`;
});

export const checkHook = Hera.fn("Hooks.check")(function* (
  keys: HookKeys,
  orgId: string,
  generation: number,
  token: string
) {
  if (!(yield* HeraMac.verify(keys, hookMessage(orgId, generation), token))) {
    return yield* HeraError.unauthorized();
  }
});
```

The message decides what a token is good for:

- Start it with a name and version for this use, so a token made for one purpose does not pass for another under the same key.
- Put in it everything the token grants, such as the org. Join the fields with a character none of them can contain.
- A token does not expire. Sign a stored generation number and raise it to revoke, or sign an expiry and check it yourself.

Whoever has the URL has the credential: keep the path out of your logs. When the sender can sign the body, use `HeraWebhook.verifyHmac`.

## 2. Typed Worker-to-Worker RPC (`@sibylline-labs/hera/rpc`)

`Hera.rpcMethod` and `Hera.rpcClient` provide schema-validated RPC across Cloudflare Worker service bindings or Durable Object stubs. The callee returns a Structured-Clone-safe `HeraRpcResult<A>` wire envelope:

- Success: `{ ok: true, value }`.
- Failure: `{ ok: false, status, code, error, message, requestId?, retryAfter?, issues?, fields? }`.

### Server-Side `Hera.rpcMethod`

The spec is `{ name?, service?, input?, layer?, onDefect?, telemetry?, handler }`. `name` is the method name (required in the object form; `Hera.rpcMethod(name, spec)` also works). There is no `output` schema: the handler's return value becomes `value` after being normalized for Structured Clone — preserving primitives (`undefined`, `null`, `boolean`, `number`, `string`, `bigint`), `Date`, `RegExp`, boxed primitives, `ArrayBuffer` and typed views, `Array`, `Map`, `Set`, and cyclic object/collection references, while copying custom class instances onto plain `Object.prototype` records, masking `Redacted` values as `"[REDACTED]"`, and omitting `Error`, functions, and symbols. The handler receives the decoded `input` and a `HeraRpcHandlerContext` (`method`, `service`, `requestId`, `heraCtx`, `tenant?`). A call provides `HeraTenantCtx` when it carries a tenant and `HeraCtx` otherwise, never `HeraAuthedCtx`: a handler that requires it does not compile, in `rpcMethod` and `httpRpcMethod` alike, even when `layer` would supply it. The handler's requirements must be concrete: `unknown`, or a type parameter of your own wrapper, is refused too. `onDefect` (`meta?.onDefect ?? spec.onDefect`) runs inside the calling fiber before the `rpc.<service>.<method>` span and context layers exit (including when `spec.layer` dies during construction), so a `.sync` log line written from `onDefect` carries the call's `request_id`, `org_id`, `actor_id`, `trace_id` and `span_id` (and exports through `HeraTelemetry` when `telemetry` is set); a throw inside `onDefect` is trapped so the boundary still returns `{ ok: false, status: 503, code: "<service>_unavailable" }`.

A logger in `layer` (`createHeraLogger({ ... }).layer`) becomes the call's logger: the handler's lines and Hera's own go to its sink with its bound fields and redaction rules, and the call's `request_id`, `org_id` and `actor_id` are bound over its own. It also wins over a `logger` in the caller's `tenant` meta. Without one, the call logs through a default logger named after the service. A route's invoke `layer` (`route.handle(request, { layer })`) works the same way for `publicRoute` and `authedRoute`, and an `httpRpcMethod` serving a `router` passes the call's logger on to its routes.

```ts
import * as Schema from "effect/Schema";
import { Hera, OrgId } from "@sibylline-labs/hera";

export const CheckEntitlementRpc = Hera.rpcMethod({
  name: "checkEntitlement",
  service: "accounts",
  input: Schema.Struct({
    orgId: OrgId,
    feature: Schema.String,
  }),
  handler: (input, ctx) =>
    Hera.fn("AccountsRpc.checkEntitlement")(function* () {
      return {
        allowed: input.feature !== "disabled",
        requestId: ctx.requestId,
      };
    })(),
});
```

#### Declared failures in the result type

When every error a handler can fail with comes from `HeraError.define` or a registry's `define` ([service domain codes](../ERRORS.md#service-domain-codes-heraerrorcodes)), the method's result type lists them. A contract that names its failures then takes the method without a cast:

```ts
import * as Effect from "effect/Effect";
import { Hera, HeraError } from "@sibylline-labs/hera";

const Codes = HeraError.codes("accounts", {
  member_deactivated: { status: 403 },
  over_seats: { status: 402 },
});
class MemberDeactivated extends Codes.define("MemberDeactivated", { code: "member_deactivated" }) {}
class OverSeats extends Codes.define("OverSeats", { code: "over_seats" }) {}

type Fail<S extends number, C extends string> = {
  readonly ok: false;
  readonly status: S;
  readonly code: C;
};
type VerifyResult =
  | { readonly ok: true; readonly value: { readonly seat: number } }
  | Fail<403, "member_deactivated">
  | Fail<402, "over_seats">
  | Fail<503, "accounts_unavailable">;

const verify = Hera.rpcMethod({
  name: "verify",
  service: "accounts",
  handler: (): Effect.Effect<{ readonly seat: number }, MemberDeactivated | OverSeats> =>
    Effect.fail(new OverSeats()),
});

export const answer = (): Promise<VerifyResult> => verify();
```

- `<service>_unavailable` / 503 is always in the union, because any defect answers it. Write `service` as a literal to get its exact code; a `string` gives `${string}_unavailable`.
- With an `input` schema, `invalid_rpc_input` / 400 is in the union too.
- If the handler can also fail with a plain `HeraError` (`HeraError.notFound()`, a registry's `make`) or any other error, or declares no failure, the result stays the wide `HeraRpcResult<A>`.
- `HeraRpcFailOf<E, InputSchema, Service>` is the failure arm on its own, and `HeraRpcMethod<InputSchema, A, F>` takes one.

### Caller-Side `Hera.rpcClient`

`Hera.rpcClient(binding | () => binding, { service?, codes?, onTransportError?, retry?, propagate? })` wraps a service binding or Durable Object stub whose methods are `rpcMethod`s (or entrypoint methods returning plain values or a `Response`). Each method becomes an `Effect` that:

- Passes a raw `Response` (`instanceof Response`, 2xx or non-2xx) through unchanged as the success value (`isHeraRpcResult` refuses `Response`, so a non-2xx `Response` is never misread as an `{ ok: false, status }` failure envelope). For HTTP forwarding across a Worker service binding, prefer `Hera.httpRpcMethod` and `Hera.httpRpcClient` below so no stream crosses JS RPC.
- Succeeds with the `value` of an `{ ok: true }` envelope.
- Fails with a `HeraError` rehydrated from an `{ ok: false }` envelope or an RFC 7807 problem details object (`type`, `code`, `status`), reading `code`, `status`, `fields`, `issues` and `retryAfter`/`retry_after`.
- Keeps a service domain code (and its declared status) only when its registry is in `codes` (`HeraError.codes`, see [ERRORS.md](../ERRORS.md)); any other non-catalog code becomes `${service}_unavailable`.
- Fails with `503 ${service}_unavailable` (e.g. `accounts_unavailable`; `service_unavailable` when no `service` is named) when the call itself rejects or times out. `fields.retryable` classifies the rejection (`retry.isRetryable`, default `isRetryableTransportError`; a timeout is always retryable, a thrown `HeraError` never), and the same facts, plus the 1-based `attempt` and `timedOut`, go to `onTransportError` once per failed attempt.

`rpcClient` reserves two member names, `call` (the by-name form, `client.call("method", ...args)`) and `then`. A binding that declares a method under either name is a compile error, because the client would shadow it; rename the method (`callTool`, not `call`).

`rpcClient` retries only when asked, and forwards the calling fiber's correlation and trace context only when asked:

- **Retry is opt-in (`retry`).** `retry: { attempts, backoff?, timeoutMs?, isRetryable?, onRetry? }` re-runs a rejected or timed-out call up to `attempts` times in total (the first included), sleeping a full-jitter exponential backoff on the Effect `Clock` (`min(maxMs, baseMs * 2^(n-1) * random)`, default `{ baseMs: 50, maxMs: 1000 }`, so `TestClock` drives it in tests). Each attempt re-resolves a `() => stub` binding, because a stub that has thrown stays broken. An `{ ok: false }` or problem-details refusal is a returned value and is never retried. `timeoutMs` abandons an unsettled attempt and counts it as retryable; abandoning does not cancel the call, so set it only on calls that are safe to apply twice. On exhaustion the 503 carries `fields.attempts` and `fields.timedOut`. `onRetry({ service, method, attempt, backoffMs, errorName, timedOut })` fires before each sleep.
- **The default predicate follows Cloudflare's flags.** `isRetryableTransportError` never retries an `overloaded` error (retrying worsens the overload), retries a `retryable` one, never retries a `remote` one (thrown by the callee's own code), and otherwise matches transient `workerd` messages (`Network connection lost.`, `Durable Object reset`, ...). Pass `isRetryable` to override it. This also changes `fields.retryable` for clients without `retry`: an `overloaded` error, or a `remote` one that is not flagged `retryable`, now reports `false`. A throwing `isRetryable` or `onRetry` is a defect.
- **Without `retry`, retrying is the caller's concern.** Use `fields.retryable` to decide. A deterministic refusal (a 4xx `code`) is never retryable.
- **Propagation is opt-in (`propagate: true`).** With it, `rpcClient` appends one marked `HeraRpcInvokeMeta` (`{ __heraRpcMeta: true, requestId, orgId, actorId, traceparent, baggage }`) as the last argument, read from the calling fiber: the Hera ctx in scope, the active span as a W3C `traceparent` (`00-<trace id>-<span id>-<flags>`), and the inbound `baggage` of the RPC call the fiber serves. The receiving `rpcMethod` lifts it off its arguments (`extractTrailingRpcMeta`), so a zero-argument call still sees `input` as `undefined`. Its `rpc.<service>.<method>` span parents under the caller's client span, so one trace runs across the hop, and it runs under the caller's `requestId`. A malformed or all-zero `traceparent` is ignored and the callee starts a fresh trace.
- **A caller's org is log correlation, never a tenant.** An `orgId` / `actorId` that arrives only in the appended meta reaches the callee's log lines (`org_id`, `actor_id`) when the callee has no tenant of its own; it never builds `HeraTenantCtx` or `HeraCtx.actorId`. The callee's tenant still comes from `meta.tenant`, an explicit `meta.orgId` (the second argument), or an `orgId` field in the input. Put `orgId` in the input so the handler runs under `HeraTenantCtx`.
- **Explicit meta wins.** A second argument you pass yourself (`{ requestId }`, `{ orgId }`) keeps every field it sets; the appended meta fills only the rest. A forwarder whose last argument is already a marked meta has it merged, never duplicated.
- **`baggage` is opaque.** It is forwarded hop to hop and never logged or set as a span attribute. A value over `MAX_BAGGAGE_LENGTH` (8192) characters, or one with a line break, is dropped whole.
- **Why the default is off.** Without `propagate`, the caller's arguments cross untouched, exactly as before propagation existed. Turn it on only for a binding whose callee is an `rpcMethod` that strips a trailing meta, and only once every caller and callee on that edge runs such a Hera: an older `rpcMethod` reads a second argument as its tenant-bearing meta, so an appended meta would make it adopt the caller's org as its tenant, and a zero-argument call would hand it the meta as its input. A plain method (a Durable Object stub, a wrapper that calls `rpcMethod(...)()` itself) binds the extra argument into its next optional parameter. A test double from `makeTestRpcDouble` lifts an appended meta the same way `rpcMethod` does.

```ts
import {
  Hera,
  type HeraRpcInvokeMeta,
  type HeraRpcResult,
  type OrgId,
} from "@sibylline-labs/hera";

// The shape `cf workers types` generates for the accounts service binding.
declare const env: {
  readonly ACCOUNTS: {
    checkEntitlement(
      input: { readonly orgId: string; readonly feature: string },
      meta?: HeraRpcInvokeMeta,
    ): Promise<HeraRpcResult<{ readonly allowed: boolean; readonly requestId: string }>>;
  };
};

const accounts = Hera.rpcClient(() => env.ACCOUNTS, {
  service: "accounts",
  retry: { attempts: 3, backoff: { baseMs: 50, maxMs: 1000 }, timeoutMs: 10_000 },
});

export const canUseFeature = Hera.fn("Entitlements.canUse")(function* (
  orgId: OrgId,
  feature: string,
) {
  const res = yield* accounts.checkEntitlement({ orgId, feature });
  return res.allowed;
});
```

### HTTP over RPC (`Hera.httpRpcMethod`, `Hera.httpRpcClient`)

Forward HTTP across a service binding with these, never with a method that takes a raw `Request` or returns a raw `Response`. A `Request` or `Response` with a body crosses Workers JS RPC as a stream plus a `StreamCanceler` capability, and workerd can cancel the callee as hung after it already answered, killing its `waitUntil` work ([cloudflare/workerd#8674](https://github.com/cloudflare/workerd/issues/8674)). Reading the body to the end does not always avoid it. The HTTP-over-RPC primitive sends plain structured-clone envelopes instead, which carry no stream:

- `HttpRpcRequest`: `{ url, method, headers, body }` and `HttpRpcReply`: `{ status, headers, body }`. `headers` is every `[name, value]` pair in order, each `set-cookie` its own pair; `body` is the whole body as an `ArrayBuffer`, or `null` for `GET` / `HEAD`, a null-body status (`101`, `204`, `205`, `304`) or no body.
- `toHttpRpcRequest(request, { maxBytes? })` and `toHttpRpcReply(response, { maxBytes? })` read the body whole up to `maxBytes` (default `MAX_HTTP_RPC_BYTES`, 25 MiB; at most `MAX_JS_RPC_MESSAGE_BYTES`, workerd's 32 MiB message limit). A request over the cap rejects with `413 payload_too_large`, refused on its declared `content-length` before a byte is read and otherwise as soon as the stream passes the cap; a reply over the cap rejects with `502 bad_gateway`.
- `fromHttpRpcRequest(input)` and `fromHttpRpcReply(reply)` take either the envelope or the raw Web value, so the caller and the callee can deploy in either order. Anything else is a `400 invalid_rpc_input` or a `502 bad_gateway`.

`Hera.httpRpcMethod(name, { service?, maxBytes?, layer?, onDefect?, telemetry?, handler | router })` is an `rpcMethod` that reads the request (envelope or raw `Request`), answers it with `handler(request, ctx)` (an Effect of a `Response`) or a `Hera.router` dispatched with the call's `heraCtx` and `tenant`, and returns `Promise<HeraRpcResult<HttpRpcReply>>`. It inherits `rpcMethod`'s span, invoke meta and defect trapping. Have the entrypoint method return its call:

```ts
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  Hera,
  type HeraRouter,
  type HeraRpcInvokeMeta,
  type HeraRpcResult,
  type HttpRpcReply,
  type HttpRpcRequest,
} from "@sibylline-labs/hera";

declare const api: HeraRouter; // Hera.router([...]) over the Worker's routes

const handleMethod = Hera.httpRpcMethod("handle", { service: "api", router: api });

export class ApiEntrypoint extends WorkerEntrypoint {
  handle(input: HttpRpcRequest, meta?: HeraRpcInvokeMeta): Promise<HeraRpcResult<HttpRpcReply>> {
    return handleMethod(input, meta);
  }
}
```

`Hera.httpRpcClient(binding | () => binding, { method?, maxBytes?, ...rpcClient options })` gives `fetch(request): Effect<Response, HeraError>`. It sends an `HttpRpcRequest` to `method` (default `"handle"`), fails `413` before calling the binding when the body is over the cap, and rebuilds the callee's `Response`. It is an `rpcClient`, so `retry`, `propagate` and the `503 <service>_unavailable` mapping work as above. A callee still answering a raw `Response`, or a bare `HttpRpcReply` with no `{ ok }` envelope, is read as its reply.

```ts
import { Hera } from "@sibylline-labs/hera";

declare const env: { readonly API: { handle(input: unknown, meta?: unknown): Promise<unknown> } };

const api = Hera.httpRpcClient(() => env.API, { service: "api", propagate: true });

export const forward = Hera.fn("Gateway.forward")(function* (request: Request) {
  return yield* api.fetch(request);
});
```

`test/workerd/http-rpc.test.ts` observes it on workerd: a `POST` with a JSON body, the caller holding `waitUntil`, ends every callee invocation `ok` and returns the reply body, while a control method taking a raw `Request` it never reads is cancelled.

---

## 3. Queue Consumers (`Hera.queueConsumer`)

`Hera.queueConsumer` turns a `Hera.fn` handler into a Worker `queue` handler. It decodes every message body with an optional Effect Schema, provides `HeraCtx` (a fresh `requestId` per batch, `service` = `service ?? name`) and a span named `name`, then settles the whole batch exactly once from the handler's exit. The returned function never rejects; the [settle modes below](#settling-messages-one-by-one-settle-message-settle-group) name their one exception.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera, HeraError } from "@sibylline-labs/hera";

const Envelope = Schema.Struct({ event_id: Schema.String, org_id: Schema.String });

interface Env {
  readonly ARCHIVE: { put(key: string, body: string): Promise<unknown> };
}

const archive = Hera.queueConsumer({
  name: "Events.archive",
  service: "events",
  schema: Envelope,
  retryDelaySeconds: 60,
  handler: Hera.fn("Events.archive")(function* (batch, env: Env) {
    // batch.messages: decoded bodies. batch.invalid: the ones that failed decode, with their
    // raw body and { path, code } issues. Park them here; they settle with the batch.
    const lines = batch.messages.map((m) => JSON.stringify(m.body)).join("\n");
    yield* Effect.tryPromise({
      try: () => env.ARCHIVE.put(`events/${batch.queue}.ndjson`, lines),
      catch: (cause) =>
        HeraError.serviceUnavailable("Archive unavailable", { fields: { retryable: true }, cause }),
    });
  }),
});

export default {
  queue: (batch: MessageBatch<unknown>, env: Env) => archive(batch, env),
};
```

| Handler exit | Batch call | Log line |
|---|---|---|
| Success | `ackAll()` | none |
| `HeraError` (or `HeraError.define` instance) with `fields.retryable === true` | `retryAll({ delaySeconds })`: the error's `retryAfter`, else `retryDelaySeconds` (default `30`), rounded up to whole seconds and clamped to `0`–`86400`, [Cloudflare's 24 hours](https://developers.cloudflare.com/queues/platform/limits/). A `NaN` or infinite value is passed over | `hera.queue.batch_retry` (warn) with `code`, `delaySeconds` |
| Any other typed failure | `retryAll()`, so the queue's `max_retries` moves it to the dead-letter queue instead of dropping it | `hera.queue.batch_failed` (error) with `code` |
| Defect (`Effect.die`, a throw while building the Effect) or interrupt | `retryAll()` | `hera.queue.batch_defect` (error) with the defect's class name only, never its message |

- **A poisoned message never stalls the batch.** A body that fails decode is not a failure: Hera logs `hera.queue.message_invalid` (error) with `queue`, `messageId`, `attempts` and `issues` (paths and codes, never values) and passes it to the handler in `batch.invalid`. It is acked or retried with the rest of the batch, so a handler that must keep it parks it before returning.
- **Settlement comes first.** The batch is settled before any outcome line is written, and a throwing log sink cannot skip it. If `ackAll`/`retryAll` itself throws, Hera logs `hera.queue.settle_failed` and resolves; workerd then redelivers.
- **Contextual parameter types.** Both `Hera.fn` generators (`Hera.fn("...")(function* (batch, env: Env) { ... })`) and plain arrow handlers (`(batch, env) => ...`) receive `batch`'s decoded `HeraQueueBatch` type from `schema` without manual annotation on `batch` (omitting `: Env` types `env` as `unknown`, or takes `Env` from `Hera.queueConsumer<Env>({ ... })`).
- **Without `schema`,** bodies pass through as `unknown` and `batch.invalid` is always empty.
- **One consumer per queue shape.** A Worker bound to several queues dispatches on `batch.queue` and calls the matching consumer.
- **Producer links.** A body sent by `HeraOutbox.queueSink({ trace: true })` arrives as `{ __heraTrace: { v: 1, traceparent?, requestId? }, payload }`. The consumer unwraps it before decode (the schema sees `payload`), sets `traceparent` and `requestId` on the message, and opens its batch span (`kind: "consumer"`) with one `SpanLink` per message whose `traceparent` is valid, so the batch links back to every producer trace. When every traced message carries the same `requestId`, the batch's `HeraCtx` uses it instead of minting one. A body without a well-formed envelope passes through unchanged.

### Settling Messages One by One (`settle: "message"`, `settle: "group"`)

By default one handler exit settles the whole batch, so one bad put retries everything beside it. `settle` narrows that:

| `settle` | The handler receives | Its exit settles |
|---|---|---|
| omitted, or `"batch"` | the batch, with `batch.invalid` | the whole batch |
| `"message"` | one decoded message | that message |
| `"group"`, with `groupBy: (message) => string` | `{ queue, key, messages }`: the decoded messages that share a key | that group's messages |

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera, HeraError } from "@sibylline-labs/hera";

const Entry = Schema.Struct({ org_id: Schema.String, day: Schema.String, line: Schema.String });

interface Env {
  readonly LEDGER: { put(key: string, body: string): Promise<unknown> };
}

const ledger = Hera.queueConsumer({
  name: "Ledger.export",
  schema: Entry,
  settle: "group",
  groupBy: (message) => `${message.body.org_id}/${message.body.day}`,
  // 30 s, 60 s, 120 s, … by the message's own attempts.
  retryDelaySeconds: (attempts) => 30 * 2 ** (attempts - 1),
  // This queue carries a copy, so an undecodable message is dropped instead of dead-lettered.
  onInvalid: () => Effect.void,
  handler: Hera.fn("Ledger.export")(function* (group, env: Env) {
    const body = group.messages.map((m) => m.body.line).join("\n");
    yield* Effect.tryPromise({
      try: () => env.LEDGER.put(`ledger/${group.key}/${crypto.randomUUID()}.jsonl`, body),
      catch: (cause) =>
        HeraError.serviceUnavailable("Ledger unavailable", { fields: { retryable: true }, cause }),
    });
  }),
});

export default {
  queue: (batch: MessageBatch<unknown>, env: Env) => ledger(batch, env),
};
```

An exit means what it means for a batch: success is `ack()`, a `fields.retryable` error is a delayed `retry()`, anything else is `retry()` now. The log lines are `hera.queue.message_retry` (warn), `hera.queue.message_failed` and `hera.queue.message_defect` (error), one per failed message or group, with `messageIds` and the highest `attempts`. An undecodable message with no `onInvalid` has its `hera.queue.message_invalid` line only, and messages the run never reached share one line.

- **One message never decides another.** Messages or groups run one at a time, in arrival order, each in its own fiber, and each is settled before the next starts. A defect or an interruption in a handler, in `groupBy` or in the delay function stays with its own message or group. An invocation that dies half way has already acked what landed.
- **Nothing is acked by silence.** Cloudflare acks every message a resolved `queue` handler left unsettled. Hera settles each one itself, and retries any the run never reached. If a `retry()` call throws, the whole batch is retried, so delivery stays at least once: keep handlers idempotent. If `retryAll()` throws as well, the returned promise rejects, which redelivers too.
- **Undecodable messages** log `hera.queue.message_invalid` and go to the optional `onInvalid(message, env)`, whose exit settles them. Without `onInvalid` they are retried, and `max_retries` moves them to the dead-letter queue.
- **`retryDelaySeconds`** also takes a function of the message's 1-based `attempts`. An error's `retryAfter` still wins. A function that throws or answers no finite number falls back to 30.
- **`HeraCtx.requestId`** is the producers' request id when the messages of the unit share one, else the batch's.
- **The group key is never logged**, because it comes from message bodies.

### Sending one message from a Worker (`Hera.queueSend`)

A stateless Worker that sends one message, often from `waitUntil`, uses `Hera.queueSend(queue, schema, body, options?)`. It needs no Durable Object and no outbox. State that must be delivered with a write belongs in the outbox instead ([`HeraOutbox.queueSink`](durable-objects.md#5-sending-the-outbox-to-a-queue-heraoutboxqueuesink)).

- The body's JSON form is what `schema` decodes, strictly (unknown keys are refused), and what is sent, with `contentType: "json"`. Give the consumer the same schema. The schema needs no decoding services.
- A message over 128,000 bytes (UTF-8 JSON plus 100 bytes of queue metadata, envelope included) is refused before the send.
- `{ trace: true }` sends the body in the envelope `Hera.queueConsumer` unwraps, so the consumer's span links to yours. `delaySeconds` delays delivery.
- One try. Nothing retries for you: a send in `waitUntil` that fails is lost unless you handle it.

| Failure | `code` | Status |
|---|---|---|
| JSON cannot carry the body, or the schema refuses it | `invalid_request` (with `issues`) | 400 |
| Over the message limit | `payload_too_large` (`fields.bytes`, `fields.limit`) | 413 |
| The queue refused or failed the send | `service_unavailable` (`retryAfter: 30`) | 503 |

The error never carries the body. A failed send keeps only the binding error's `name` as its cause. The call declares no graph edge by itself: keep a `Hera.defineEventProducer` beside it.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera, type HeraQueueSendBinding } from "@sibylline-labs/hera";

const Note = Schema.Struct({ id: Schema.String, text: Schema.String });

export const notesOut = Hera.defineEventProducer({ queue: "notes", emits: ["note.written@1"] });

export const forward = (
  env: { readonly NOTES: HeraQueueSendBinding<unknown> },
  ctx: { readonly waitUntil: (promise: Promise<unknown>) => void },
  id: string,
) =>
  ctx.waitUntil(
    Effect.runPromise(
      Hera.queueSend(env.NOTES, Note, { id, text: "hello" }, { trace: true }).pipe(
        Effect.catch((error) => Effect.logError("note.forward_failed", { code: error.code })),
      ),
    ),
  );
```

### Declared Event Flows (`Hera.defineEventProducer`, `Hera.defineEventConsumer`, `Hera.queueProducer`)

A flow states, once in code, which event kinds a producer sends and which a consumer handles, so the graph draws `emits` and `consumes` edges with no pragma comment. `@sibylline-labs/pragma` reads `defineEventProducer` / `defineEventConsumer` calls statically, so the same literal-only rule as door descriptors applies.

- `Hera.defineEventProducer({ queue, emits })` (or `{ to, emits }` for a service such as a bus) declares a producer. The result is frozen.
- `Hera.defineEventConsumer({ queue, consumes, dead_letter_queue?, subjects?, role? })` (or `{ from, consumes, … }`) declares a consumer. `role` is `"handle"`, `"archive"` or `"relay"`.
- `Hera.queueProducer(flow)` builds a typed producer: `send(binding, kind, body, options?)` is an `Effect` that sends only the kinds `flow.emits` lists. Any other kind does not type-check; one that reaches run time anyway fails with `bad_request` before anything is sent. A failed send fails with `internal_error`, with the binding's error as its cause.
- `Hera.queueConsumer({ name, flow, handler })` carries the consumer flow on the returned handler as `.flow`. It does not filter messages: a kind outside `consumes` still reaches the handler.

```ts
import * as Effect from "effect/Effect";
import { Hera, type HeraQueueSendBinding } from "@sibylline-labs/hera";

export const jobsOut = Hera.defineEventProducer({ queue: "jobs", emits: ["job.queued@1", "job.cancelled@1"] });
export const jobsIn = Hera.defineEventConsumer({
  queue: "jobs",
  consumes: ["job.queued@1"],
  dead_letter_queue: "jobs-dlq",
  role: "handle",
});

const jobs = Hera.queueProducer(jobsOut);

interface Env {
  readonly JOBS: HeraQueueSendBinding<{ readonly id: string }>;
}

export const enqueue = (env: Env, id: string) => jobs.send(env.JOBS, "job.queued@1", { id });

export const consumeJobs = Hera.queueConsumer({
  name: "Jobs.consume",
  flow: jobsIn,
  handler: () => Effect.void,
});
```
