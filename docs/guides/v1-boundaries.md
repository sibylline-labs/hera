# Typed Boundary Primitives (`@sibylline-labs/hera/v1`)

`@sibylline-labs/hera/v1` provides encapsulated, zero-runtime-overhead boundary primitives for `@sibylline-labs/pragma` `1.0.0-alpha1`: typed object state machines (`entry` vs `minted`), wire envelopes (`srn:wire:`), anchored verifiers, unified inbound doors (HTTP, webhook, binding, WebSocket, cron/alarm, opaque proxy, queue), and outbound clients (cast-free BFF, Effect RPC, and queue producers).

- **Pure descriptors (`@sibylline-labs/hera/v1/descriptors`)**: zero runtime `effect` imports, zero `src/server/**` imports, zero ambient runtime types — safe for browser bundles and pure TypeScript packages.
- **Full Worker runtime (`@sibylline-labs/hera/v1`)**: re-exports all pure descriptors plus `verifier`, `doorRouter`, `queueDoor`, cast-free `bffClient`, `rpcBoundary`, `queueClient`, and the `HeraV1` namespace. Named imports of `defineDoor`, `defineClient`, and `defineTransition` are pure `(d) => d` identity helpers that inline to zero runtime bytes under `esbuild` / Vite.

---

## 1. Flat 8-Scheme SRN Grammar (`srn:wire:` & `srn:obj:http/raw@1`)

Eight flat SRN schemes cover the entire estate (deployment environment rides as an `env` dimension, never an SRN segment):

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
    ctx: { kind: "minted", owner: "srn:svc:acme-accounts" },
    "ctx-admin": {
      kind: "minted",
      owner: "srn:svc:acme-accounts",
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
    received: { kind: "minted", owner: "srn:svc:acme-accounts", terminal: true, schema: PortalMeSchema },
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
    ctx: { kind: "minted", owner: "srn:svc:acme-accounts" },
  },
});

type Presented = StateOf<typeof Session, "presented", { readonly cookie: string }>;

const verifyTransition = defineTransition({
  name: "Accounts.verifySession",
  from: [Session.srn("presented")],
  to: Session.srn("ctx"),
  anchor: {
    allOf: [
      { srn: "srn:secret:acme/session-signing-key", env: "prod" },
      { srn: "srn:res:cloudflare/do/accounts-org", probe: "do:accounts-org:session-row", env: "prod" },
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
type SessionCookie = StateOf<typeof Session, "cookie", string>;
type PortalResult<T> = EnvelopeOf<typeof PortalEnv, BffResult<T>>;

// Curried phantom envelope: omits runtime `envelope`, compiles cast-free.
export function createPortalClient(getBinding: () => BffFetcher | undefined) {
  return bffClient<typeof PortalEnv>()({
    from: "srn:door:acme-dash/app",
    to: "srn:door:acme-gateway/dash-bff",
    getBinding,
    calls: (send) => ({
      me: (cookie: SessionCookie): Effect.Effect<PortalResult<{ readonly orgId: string }>> =>
        send<{ readonly orgId: string }>({ method: "GET", path: "/v1/portal/me", cookie }),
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
      me: (cookie: SessionCookie): Effect.Effect<PortalResult<{ readonly orgId: string }>> =>
        send<{ readonly orgId: string }, typeof PortalEnv>({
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
