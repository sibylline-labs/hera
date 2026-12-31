# Typed Boundary Primitives (`@sibylline-labs/hera/v1`)

## How `/v1` and Pragma 2.0 fit together

They are two layers of one model, not two competing API generations.

- **`/v1` descriptors (sections 1-5 and 7)** declare boundaries in source code: objects, wire envelopes, verifiers, doors and clients. Pragma reads them into its `1.0.0-alpha1` graph. That number versions the graph format, not the Pragma package: Pragma 2.0 assembles the same graph.
- **Pragma 2.0 `pragma.ts` (section 6)** adds directory-level ownership on top: `defineService` states which doors, clients and Durable Objects a service owns, and `Hera.createWorker` wires the Worker from that value.

`pragma lint` checks both together. A service with a `pragma.ts` states its doors and clients there and writes no second `defineDoor` / `defineClient` copy in `src/`; its objects, envelopes and verifiers stay in source. In a `pragma.ts`, `defineDoor` and `defineClient` are imported from `@sibylline-labs/pragma`; the functions of the same names in `@sibylline-labs/hera/v1` are for source without one.

| Hera | Pragma it is tested against | Effect (required / tested) | TypeScript (tested) |
|---|---|---|---|
| `main`, unreleased | `2.0.0-alpha13`: the snippets of sections 2-5 and 7, with a `createWorker` estate | `^4.2.2` / `4.2.2` | `5.9.3` |
| `0.4.1` (first with `Hera.createWorker`) | `2.0.0-alpha2`: `createWorker` types only | `^4.0.0` / `4.0.6` | `5.9.3` |

Pragma is not a dependency of Hera: `createWorker` matches the `defineService` value by shape.


`@sibylline-labs/hera/v1` provides encapsulated, zero-runtime-overhead boundary primitives for `@sibylline-labs/pragma` `1.0.0-alpha1`: typed object state machines (`entry` vs `minted`), wire envelopes (`srn:wire:`), anchored verifiers, unified inbound doors (HTTP, webhook, binding, WebSocket, cron/alarm, opaque proxy, queue), and outbound clients (cast-free BFF, Effect RPC, and queue producers).

- **Pure descriptors (`@sibylline-labs/hera/v1/descriptors`)**: zero runtime `effect` imports, zero `src/server/**` imports, zero ambient runtime types — safe for browser bundles and pure TypeScript packages.
- **Full Worker runtime (`@sibylline-labs/hera/v1`)**: re-exports all pure descriptors plus `verifier`, `doorRouter`, `queueDoor`, cast-free `bffClient`, `rpcBoundary`, `queueClient`, and the `HeraV1` namespace. Named imports of `defineDoor`, `defineClient`, and `defineTransition` are pure `(d) => d` identity helpers that inline to zero runtime bytes under `esbuild` / Vite.

---

## 1. Flat 8-Scheme SRN Grammar (`srn:wire:` & `srn:obj:http/raw@1`)

Eight flat SRN schemes cover the entire estate (deployment environment rides as an `env` dimension, never an SRN segment). This is the current SRN grammar.

| Scheme | Format | Role |
|---|---|---|
| `svc` | `srn:svc:<service>` | Deployable process / Worker |
| `door` | `srn:door:<service>/<door>` | Inbound boundary (HTTP, webhook, binding, WS, queue, cron) |
| `res` | `srn:res:<provider>/<type>[/<id>]` | External or platform resource (queue, DO, cron, alarm, IdP, `public-web`) |
| `obj` | `srn:obj:<owner>/<name>[#<state>][@<ver>]` | Typed payload, contract, event, or lifecycle object (`srn:obj:http/raw@1` for opaque proxy passthroughs) |
| `wire` | `srn:wire:<owner>/<name>[@<ver>]` | Wire response or message envelope (with optional `refusals`) |
| `secret` | `srn:secret:<owner>/<name>` | Cryptographic root of trust / credential |
| `flag` | `srn:flag:<owner>/<name>` | Runtime boolean gate / rollout dial |
| `config` | `srn:config:<owner>/<name>` | Plain runtime configuration |

Two other forms appear in Hera and are not this grammar:

- `srn:entrypoint:`, `srn:service:` and `srn:contract:` are legacy Pragma 0.x forms, used by [`Hera.defineEntrypoint`](workers-and-routes.md#declaring-a-door-heradefineentrypoint).
- [`HeraSchema.Srn`](schema-and-config.md) validates a runtime resource name (`srn:sibylline:<service>:<env>:<kind>:<id>`). It rejects the `svc`, `door`, `res`, `obj` and `wire` schemes above.

---

## 2. Objects, Wire Envelopes & Unforgeable Phantom Brands

Declare each object state machine and wire envelope once with `defineObject` and `defineEnvelope`. Entry states are branded with zero wrapper allocation via `.wrap(state, value)`; minted states can only be produced by an anchored `verifier`.

```ts
import * as Schema from "effect/Schema";
import {
  defineEnvelope,
  defineObject,
  type EnvelopeOf,
  type StateOf,
} from "@sibylline-labs/hera/v1/descriptors";
import type { BffResult } from "@sibylline-labs/hera/v1";

export const Session = defineObject({
  id: "srn:obj:acme/session@1",
  states: {
    cookie: { kind: "entry" },
    presented: { kind: "entry" },
    ctx: { kind: "minted", owner: "acme-accounts" },
    "ctx-admin": {
      kind: "minted",
      owner: "acme-accounts",
      independent: true,
    },
  },
  order: ["ctx-admin", "ctx"],
  alias: { "ctx-admin": "Admin", ctx: "Member" },
});

export const PortalMeSchema = Schema.Struct({
  orgId: Schema.String,
  email: Schema.String,
});

export const PortalMe = defineObject({
  id: "srn:obj:acme/portal-me@1",
  states: {
    received: { kind: "minted", owner: "acme-accounts", terminal: true, schema: PortalMeSchema },
  },
});

export const PortalResultEnv = defineEnvelope({
  id: "srn:wire:acme/portal-result@1",
  refusals: [
    { code: "unauthorized", retryable: false },
    { code: "gateway_unavailable", retryable: true },
  ],
});

export type SessionCookie = StateOf<typeof Session, "cookie", string>;
export type PresentedSession = StateOf<typeof Session, "presented", { readonly cookie: SessionCookie }>;
export type ProductCtx = StateOf<typeof Session, "ctx", { readonly orgId: string; readonly actorId: string }>;
export type ReceivedPortalMe = StateOf<typeof PortalMe, "received">;
export type PortalResult<T> = EnvelopeOf<typeof PortalResultEnv, BffResult<T>>;

// Entry states wrap with zero runtime allocation; minted states fail at compile time and runtime.
const cookie: SessionCookie = Session.wrap("cookie", "sid=valid_123");
void cookie;
```

---

## 3. Anchored Transitions & Verifiers (`defineTransition`, `verifier`)

`defineTransition` is a zero-overhead `(d) => d` descriptor; `verifier(spec, impl)` wraps an Effectful implementation under `Hera.fn(spec.name)`, brands its output into the target minted state, preserves typed `HeraError` refusals, and catches defects into `503 internal_unavailable` carrying only the safe class/tag name.

`pragma lint` reads these calls as text. Write `from` and `to` as literal SRNs, `owner` as the bare service name, and `probe` in one of its forms: `deploy:<substrate>/<resource>`, `infra:<check>`, `https://<url>` or `eth_call:<chain>:<address>:<calldata>`.

```ts
import * as Effect from "effect/Effect";
import { HeraError } from "@sibylline-labs/hera";
import {
  defineObject,
  defineTransition,
  verifier,
  type StateOf,
} from "@sibylline-labs/hera/v1";

const Session = defineObject({
  id: "srn:obj:acme/session@1",
  states: {
    presented: { kind: "entry" },
    ctx: { kind: "minted", owner: "acme-accounts" },
  },
});

type Presented = StateOf<typeof Session, "presented", { readonly cookie: string }>;

const verifyTransition = defineTransition({
  name: "Accounts.verifySession",
  from: ["srn:obj:acme/session#presented@1"],
  to: "srn:obj:acme/session#ctx@1",
  anchor: {
    allOf: [
      { srn: "srn:secret:acme/session-signing-key", env: "prod" },
      { srn: "srn:res:cloudflare/do/accounts-org", probe: "deploy:cloudflare/accounts-org", env: "prod" },
    ],
  },
  env: "prod",
});

export const verifySession = verifier(verifyTransition, (input: Presented) =>
  input.cookie.startsWith("sid=")
    ? Effect.succeed({ orgId: "org_01J", actorId: "usr_01J" })
    : Effect.fail(HeraError.unauthorized("Invalid session", { code: "invalid_session" })),
);
```

---

## 4. Inbound Doors (`defineDoor`, `doorRouter`, `queueDoor`)

`defineDoor` is a pure `(d) => d` identity helper covering public HTTP, webhooks, service bindings, split WebSocket doors (`via: "https"` upgrade minting a lease + `via: "ws"` frames), cron/alarm doors (`exposure: "cron"`, `via: "cron"`), opaque HTTP proxy passthroughs (`OPAQUE_HTTP_RAW_SRN = "srn:obj:http/raw@1"`), and queue consumers (`exposure: "queue"`, `via: "queue:pull"`).

This is the door declaration for new code. [`Hera.defineEntrypoint`](workers-and-routes.md#declaring-a-door-heradefineentrypoint) is the legacy route descriptor, which Pragma 2.0 does not read.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera } from "@sibylline-labs/hera";
import {
  OPAQUE_HTTP_RAW_SRN,
  cronResSrn,
  defineDoor,
  doorRouter,
  queueDoor,
  type QueueDoorMessage,
} from "@sibylline-labs/hera/v1";

// 1. WebSocket split: HTTPS handshake mints lease; WS door accepts lease + frames.
export const wsConnectDoor = defineDoor({
  door: "srn:door:acme-bus/connect",
  exposure: "public",
  via: "https",
  accepts: ["srn:obj:acme-bus/ConnectToken#raw@1"],
  returns: ["srn:obj:acme-bus/WsLease#verified@1"],
  mints: {
    from: ["srn:obj:acme-bus/ConnectToken#raw@1"],
    to: "srn:obj:acme-bus/WsLease#verified@1",
    anchor: "srn:secret:acme-bus/BUS_LEASE_HMAC_KEY",
  },
  impact_floor: "U1",
});

export const wsStreamDoor = defineDoor({
  door: "srn:door:acme-bus/stream",
  exposure: "public",
  via: "ws",
  accepts: ["srn:obj:acme-bus/WsLease#verified@1", "srn:obj:acme-bus/ClientFrame#raw@1"],
  returns: ["srn:obj:acme-bus/ServerEvent#pushed@1"],
  envelope: "srn:wire:acme-bus/WsFrameEnvelope@1",
  impact_floor: "U1",
});

// 2. Cron trigger door
export const billingCronDoor = defineDoor({
  door: "srn:door:acme-scheduler/billing-meter",
  exposure: "cron",
  via: "cron",
  from: cronResSrn("billing-meter"),
  accepts: ["srn:obj:acme-scheduler/CronTick#platform@1"],
});

// 3. Opaque HTTP proxy passthrough door
export const proxyDoor = defineDoor({
  door: "srn:door:acme-proxy/ingress",
  exposure: "public",
  via: "https",
  accepts: [OPAQUE_HTTP_RAW_SRN],
  returns: [OPAQUE_HTTP_RAW_SRN],
  impact_floor: "U1",
});

// 4. Executable HTTP door router
export const appRouter = doorRouter(
  proxyDoor,
  [
    Hera.publicRoute({
      name: "Proxy.health",
      method: "GET",
      path: "/healthz",
      handler: () => Effect.succeed({ ok: true }),
    }),
  ],
  { prefix: "/v1" },
);

// 5. Executable queue consumer door
const EventPayload = Schema.Struct({ eventId: Schema.String });
export const eventsDoor = queueDoor({
  door: defineDoor({
    door: "ingest",
    exposure: "queue",
    via: "queue:pull",
    from: "srn:res:cloudflare/queue/events",
    accepts: ["srn:obj:acme/event#ingested@1"],
    envelope: "srn:wire:acme/event@1",
  }),
  decode: EventPayload,
  handle: (_msg: QueueDoorMessage<{ readonly eventId: string }>) => Effect.void,
});
```

---

## 5. Outbound Clients (`defineClient`, Cast-Free `bffClient`, `rpcBoundary`, `queueClient`)

`bffClient` eliminates manual `as Effect.Effect<...>` casts even when omitting runtime `envelope` so static tooling derives the envelope from method return types:

- **Curried phantom envelope** (`bffClient<typeof MyEnv>()({ ... })` or `bffClient<"srn:wire:...">()({ ... })`): omits runtime `envelope`, locks `send` to that `srn:wire:` ID, infers all methods, and rejects mismatched envelopes at compile time.
- **Single-call without runtime `envelope`** (`bffClient({ ..., calls: (send) => ({ m: () => send<Payload, typeof MyEnv>(...) }) })`): preserves single-call AST structure while enforcing one uniform `srn:wire:` envelope across all methods in `calls`.
- **Direct with runtime `envelope`** (`bffClient({ ..., envelope: MyEnv | MyEnv.id })`): locks `send` to that `srn:wire:` ID and attaches it to `.client.envelope`.

```ts
import * as Effect from "effect/Effect";
import {
  bffClient,
  defineEnvelope,
  defineObject,
  queueClient,
  rpcBoundary,
  type BffFetcher,
  type BffResult,
  type EnvelopeOf,
  type StateOf,
} from "@sibylline-labs/hera/v1";

const Session = defineObject({
  id: "srn:obj:acme/session@1",
  states: { cookie: { kind: "entry" } },
});
const PortalEnv = defineEnvelope({ id: "srn:wire:acme/portal-result@1" });
/** @pragma:obj srn:obj:acme/session#cookie@1 */
type SessionCookie = StateOf<typeof Session, "cookie", string>;
/** @pragma:obj srn:obj:acme/portal-me#received@1 */
type PortalMe = { readonly orgId: string };
/** @pragma:wire srn:wire:acme/portal-result@1 */
type PortalResult<T> = EnvelopeOf<typeof PortalEnv, BffResult<T>>;

// Curried phantom envelope: omits runtime `envelope`, compiles cast-free.
export function createPortalClient(getBinding: () => BffFetcher | undefined) {
  return bffClient<typeof PortalEnv>()({
    from: "srn:door:acme-dash/app",
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (cookie: SessionCookie): Effect.Effect<PortalResult<PortalMe>> =>
        send<PortalMe>({ method: "GET", path: "/v1/portal/me", cookie }),
    }),
  });
}

// Single-call omitting runtime `envelope`: compiles cast-free via `send<T, Env>`.
export function createSingleCallPortalClient(getBinding: () => BffFetcher | undefined) {
  return bffClient({
    from: "srn:door:acme-dash/app",
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (cookie: SessionCookie): Effect.Effect<PortalResult<PortalMe>> =>
        send<PortalMe, typeof PortalEnv>({
          method: "GET",
          path: "/v1/portal/me",
          cookie,
        }),
    }),
  });
}

// Typed RPC boundary & queue producer
export const accountsRpc = (getBinding: () => { ping(): Promise<{ ok: true; value: string }> }) =>
  rpcBoundary({ to: "srn:svc:acme-accounts", via: "binding" }, getBinding);

export const eventsProducer = queueClient({
  from: "srn:svc:acme-gateway",
  to: "srn:res:cloudflare/queue/events",
  via: "queue:push",
  envelope: "srn:wire:acme/event@1",
  in: ["srn:obj:acme/event#ingested@1"],
});
```

---

## 6. A Worker From Its `pragma.ts` (`Hera.createWorker`)

`Hera.createWorker(service, handlers, options?)` reads the `defineService(...)` value of `@sibylline-labs/pragma` 2.0 and wires the Worker from it. Doors, clients and Durable Objects are stated once, in `pragma.ts`, so no second file repeats them. Import it from `@sibylline-labs/hera` or `@sibylline-labs/hera/server`.

```ts no-check
// apps/orders/pragma.ts
import { defineClient, defineDoor, defineDurableObject, defineService } from "@sibylline-labs/pragma";
import { DomainWorker, OrgTenant } from "../../pragma";

export default defineService("acme-orders", {
  archetype: DomainWorker,
  tenant: OrgTenant,
  owns: {
    durableObjects: [
      defineDurableObject({ binding: "OrdersTenant", className: "OrdersTenant", jurisdiction: "us" }),
    ],
  },
  doors: { rpc: defineDoor({ door: "srn:door:acme-orders/rpc", accepts: ["srn:obj:acme-orders/caller#presented"] }) },
  clients: { ledger: defineClient({ to: "srn:svc:acme-ledger" }) },
});
```

```ts no-check
// apps/orders/src/caller.ts
import { Hera } from "@sibylline-labs/hera";
import { defineObject, verifier } from "@sibylline-labs/hera/v1";
import { readOrgToken } from "./org-token";

export const Caller = defineObject({
  id: "srn:obj:acme-orders/caller",
  states: { presented: { kind: "entry" }, verified: { kind: "minted", owner: "acme-orders", terminal: true } },
});

/** The org a caller's token was signed for. */
export const callerOrg = Hera.verifiedOrg(
  verifier(
    {
      name: "Orders.callerOrg",
      from: ["srn:obj:acme-orders/caller#presented"],
      to: "srn:obj:acme-orders/caller#verified",
      anchor: "srn:secret:acme-orders/org-token-key",
    },
    // Checks the signature and expiry, and answers the token's own `{ orgId }` claim.
    (env: Env, token: string) => readOrgToken(env.ORG_TOKEN_KEY, token),
  ),
);
```

```ts no-check
// apps/orders/src/index.ts
import { WorkerEntrypoint } from "cloudflare:workers";
import { Hera } from "@sibylline-labs/hera";
import service from "../pragma";
import { callerOrg } from "./caller";

const orders = Hera.createWorker<Env>()(
  service,
  {
    rpc: (ctx, input: { readonly id: string }) =>
      Hera.fn("orders.total")(function* () {
        const tenant = yield* ctx.tenantDo("OrdersTenant");
        const total = yield* Hera.rpcClient(tenant).total(input.id);
        yield* ctx.clients.ledger.record(input.id, total);
        return total;
      })(),
  },
  { clients: { ledger: (env: Env) => Hera.rpcClient(env.LEDGER) } },
);

export class OrdersEntrypoint extends WorkerEntrypoint<Env> {
  total(token: string, id: string) {
    const { env } = this;
    return Hera.rpcMethod({
      name: "total",
      service: "orders",
      handler: Hera.fn("orders.entry")(function* () {
        const org = yield* callerOrg(env, token);
        return yield* orders.dispatch("rpc", { env, org }, { id });
      }),
    })();
  }
}

export default orders;
```

- **Handlers** have one key per door in the spec. A missing key and an extra key do not compile, and throw `TypeError` at construction for a caller TypeScript did not check. Annotate a handler's `input`; the spec does not state its type. A door that callers reach through several methods takes [a map of handlers](#a-door-with-several-methods).
- **`ctx.clients`** has exactly the clients in the spec. `options.clients` holds one factory for each, and is required when the spec declares any. A client that only a Durable Object calls [takes none](#a-client-only-a-durable-object-calls-durableobjectclients). Annotate the factory's `env`, or TypeScript types the bag before it has read the factories. A client is built when a handler first reads it, once per dispatch.
- **`ctx.tenantDo(binding)`** answers the stub of `org:<OrgId>`, in the jurisdiction the spec declares. It takes only a namespace of `Env`, and refuses at run time a binding the spec does not own (`forbidden`), a service whose tenant key pattern is not `org:<ulid>` (`forbidden`), and an owned binding that `env` lacks (`durable_object_unavailable`). See [ERRORS](../ERRORS.md#service-worker-codes-heracreateworker).
- **`org`** is a `HeraVerifiedOrg`: proof that this Worker verified who is calling. An `OrgId` does not compile, and is refused at run time (`invalid_subject`) before the handler runs, because its format says nothing about who sent it. The same goes for an object literal, a spread, a cast and a structured clone. A proof does not cross RPC or a queue, so each Worker verifies its own caller. The handler reads the plain `OrgId` as `ctx.org`. There are two ways to get a proof:
  - `Hera.verifiedOrg(verifier(...))` answers one when the verifier succeeds. The verifier's payload carries the `orgId` it read from the credential it checked. Never copy an `orgId` the caller sent beside the credential.
  - `ctx.verifiedOrg` in a `Hera.authedRoute` handler, when the route has a `resolveAuth` or the invocation passes its `tenant`. A route that only inherits an ambient `HeraTenantCtx` gets one that `dispatch` refuses, since `Hera.rpcMethod` fills that context from its caller's input.
- **When the platform is the credential**, as for a cron trigger or an entrypoint that only one Worker's service binding names, still write the verifier. Anchor it on that resource with a `probe`, for example `{ srn: "srn:res:cloudflare/cron/acme-orders", probe: "deploy:cloudflare/cron/acme-orders" }`, so the trust is stated where a reviewer and `pragma lint` read it.
- **`null`** says that the invocation has no org, and `ctx.org` is then `null`. A door takes it in three cases:
  - The door states `exposure` as `"cron"`, `"queue"`, `"public"` or `"webhook"`.
  - The service declares no `tenant`. Leaving `tenant` out therefore states that the service has no orgs to keep apart. `defineService` types `tenant` as optional for every service, so TypeScript cannot see that it is missing: `null` runs but does not compile, and you state `singleTenant` as well. A spec written as a literal compiles without it.
  - The Worker is built with [`singleTenant`](#a-worker-with-no-org-singletenant).

  On any other door, one with `exposure: "binding"` or with none stated, `null` does not compile and is refused at run time. `ctx.tenantDo` refuses an invocation with no org in every case (`invalid_subject`).
- **`open`** never waives the org. A door that declares `open` must also state its `exposure`, because `createWorker` cannot read the one Pragma takes from the Worker's config. Without it the spec does not compile, and construction throws `TypeError`.
- **`dispatch`** answers an Effect. Run it inside `Hera.rpcMethod` or a Hera route, which own the promise boundary, the wire envelope and telemetry.
- **A streaming reply**: a `"public"` door's handler may answer a `Response` whose body is still being written, such as `text/event-stream`. `dispatch` hands it back untouched, and a Hera route delivers it chunk by chunk. Do not return one across a service binding's RPC ([which reply to use](workers-and-routes.md#streaming-from-a-public-door)).
- **The default export** answers 404 on `fetch`, for a Worker reached only through its bindings. A Worker with a public door exports `Hera.worker({ fetch }, { service })` with its own router.

### A Door With Several Methods

One door often admits its caller to several operations. Give it a map of named handlers, and name the method in the invocation:

```ts no-check
// apps/tickets/src/index.ts
const tickets = Hera.createWorker<Env>()(service, {
  desk: {
    issue: (ctx, order: Order) => issue(ctx, order),
    verify: (ctx, barcode: string) => verify(ctx, barcode),
  },
  sweep: (ctx) => sweep(ctx.env),
});

tickets.dispatch("desk", { env, org, method: "verify" }, barcode);
tickets.dispatch("sweep", { env, org: null });
```

- Each method has its own input and reply, and `dispatch` types both from the name. A door with methods needs one named, and a door with a single handler takes none.
- The org rule belongs to the door. Every method of it needs the same proof, and no method can opt out.
- A name the door does not have answers `not_found` before any handler runs. An empty map, or a member that is not a function, throws `TypeError` at construction.
- The span is `<service>.<door>.<method>` and covers the whole operation. A door that answers a record of functions ends its span before the caller runs one.
- TypeScript infers `ctx` in each method. The exception is a method named like a member of every function, such as `call`: annotate its `ctx` as `HeraDoorContext<Env, Clients>`.

### A Client Only a Durable Object Calls (`durableObjectClients`)

`pragma.ts` declares every client of the service, including one that only its Durable Object calls. The Worker has no use for that client, so list it under the binding of the object that calls it:

```ts no-check
// apps/tickets/src/worker.ts
const worker = Hera.createWorker<Env>()(service, handlers, {
  clients: { mail: (env: Env) => Hera.rpcClient(env.MAIL) },
  durableObjectClients: { TicketLedger: ["payments", "signing"] },
});
```

- A listed client takes no factory and is not in `ctx.clients`. Every other declared client still needs a factory. When all are listed, leave `clients` out.
- The binding must be one the spec owns, and each client one it declares. Anything else does not compile and throws `TypeError` at construction, as does a client that is listed and also has a factory.
- Write the lists inline or `as const`. A list whose length TypeScript does not know, or an option that may be `undefined`, exempts nothing.
- The option passes nothing to the object, which builds the client from its own `env`. `pragma lint` still reports a listed client that no source calls (`arch-declaration-stale`).

### A Worker With No Org (`singleTenant`)

Some Workers serve one operator and have no org at all, while their archetype still requires a `tenant` in `pragma.ts`. State that on the Worker, with the reason. Do not invent an org to pass.

```ts no-check
// apps/kiosk/src/index.ts
const kiosk = Hera.createWorker<Env>()(
  service,
  { search: (ctx, query: Query) => search(ctx.env.KioskStore.getByName("kiosk"), query) },
  { singleTenant: { because: "Each deployment serves one operator, and its callers have no org." } },
);

kiosk.dispatch("search", { env, org: null }, query);
```

- It covers the whole Worker. Every door takes `org: null` and nothing else: a `HeraVerifiedOrg` does not compile and is refused (`invalid_subject`). A Worker that has orgs therefore cannot use it to let one door off.
- `because` is required. A missing or blank one throws `TypeError` at construction. An option whose type may be `undefined` does not count as the opt-in.
- `ctx.tenantDo` always refuses. Reach a Durable Object by its fixed name through `ctx.env`, and never by an org id that the caller sent.

`createWorker(service, handlers)` types `env` as `Cloudflare.Env`; `createWorker<Env>()(service, handlers)` takes another type. The spec is matched by shape, so Hera has no dependency on Pragma.

---

## 7. Minted Values & Custody (`Minted`, `CustodyTagged`)

`Minted<Obj, State>` is `Obj` in a minted state. Its only source is a `verifier` whose `to` ends in that state, and the result needs no cast. Pragma refuses `as Minted<...>`.

```ts
import * as Effect from "effect/Effect";
import { HeraError, type CustodyTagged, type Minted } from "@sibylline-labs/hera";
import { verifier } from "@sibylline-labs/hera/v1";

interface SpendHold {
  readonly amountMinor: number;
}

const reserve = verifier(
  {
    name: "reserve",
    from: ["srn:obj:acme/spend-hold#raw@1"],
    to: "srn:obj:acme/spend-hold#reserved@1",
    anchor: "srn:secret:acme/hold-key",
  },
  (hold: SpendHold) => (hold.amountMinor > 0 ? Effect.succeed(hold) : Effect.fail(HeraError.badRequest())),
);

declare function executePaymentRail(hold: Minted<SpendHold, "reserved">): Effect.Effect<void>;
declare function chargeCard(card: CustodyTagged<"pci">): Effect.Effect<void>;

export const pay = (raw: SpendHold) => Effect.flatMap(reserve(raw), (hold) => executePaymentRail(hold));
export const charge = (card: CustodyTagged<"pci">) => chargeCard(card);
```

`CustodyTagged<Tag>` (`"pci" | "secret" | "cookie" | "pii"`) is opaque: it is not assignable to `string` or to a payload type, so it cannot reach a typed sink. Only the vault that owns the tag casts it back. A sink typed `unknown` or `any`, `JSON.stringify` among them, still accepts it, so the static custody rules of Pragma stay necessary.
