# Schemas, Branded IDs & 3-State Configuration (`HeraSchema`, `HeraConfig`)

`@sibylline-labs/hera/schema` (`src/core/schema/`) and `@sibylline-labs/hera/config` (`src/core/config/`) provide nominal branded identifiers, value-stripping `effect/Schema` decoders, and 3-state environment secret/keyring readers for Worker services and CLIs.

---

## 1. Branded Identifiers & Eris Primitives (`@sibylline-labs/hera/schema`)

Hera wraps `effect/Schema` (`HeraSchema`) with nominal branded types so tenant, actor, and resource identifiers cannot be mixed at compile time or runtime.

### Built-In Branded Schemas

| Schema | Format / Invariant | Example |
|---|---|---|
| `HeraSchema.OrgId` (`OrgId`) | `org_<ULID>` (canonical); bare `<ULID>` accepted as an alias, kept verbatim | `"org_01HZX8VQXZ9K0M1N2P3Q4R5S6T"` |
| `HeraSchema.ActorId` (`ActorId`) | `act_<ULID>` | `"act_01HZX8VQXZ9K0M1N2P3Q4R5S6T"` |
| `HeraSchema.RequestId` (`RequestId`) | `req_<ULID>` | `"req_01HZX8VQXZ9K0M1N2P3Q4R5S6T"` |
| `HeraSchema.Ulid` (`Ulid`) | 26-char Crockford Base32 ULID | `"01HZX8VQXZ9K0M1N2P3Q4R5S6T"` |
| `HeraSchema.EventId` / `DeliveryId` / `SubscriptionId` / `AccountId` / `MemberId` | Prefixed ULIDs (`evt_`, `dlv_`, `sub_`, `acc_`, `mem_`) | `"evt_01HZX8VQXZ9K0M1N2P3Q4R5S6T"` |
| `HeraSchema.YakId` | `yak-<hex>` (4 to 16 lowercase hex chars) | `"yak-0123abcd"` |
| `HeraSchema.ClusterId` | `cls_<ULID>` | `"cls_01HZX8VQXZ9K0M1N2P3Q4R5S6T"` |
| `HeraSchema.LinearIdentifier` | `<TEAM>-<NUMBER>` (the team key may carry digits) | `"ABC-123"`, `"4U-12"` |
| `HeraSchema.Srn` (`Srn`) | `srn:sibylline:<service>:<env>:<kind>:<id>` (or the compact `srn:<kind>:<locator>`), where `<kind>` is one of `SRN_KINDS`. A runtime resource name, not the [current graph grammar](v1-boundaries.md#1-flat-8-scheme-srn-grammar-srnwire--srnobjhttpraw1): it rejects `srn:svc:` and `srn:door:` | `"srn:sibylline:billing-api:prod:secret:DATABASE_URL"` |
| `HeraSchema.ServiceName` (`ServiceName`) | Lowercase kebab-case service slug | `"billing-api"` |
| `HeraSchema.EnvName` (`EnvName`) | Kebab-case environment name (1 to 32 chars). Canonical values: `local`, `dev`, `staging`, `prod`, `prod-uc1`, `preview`, `test`, `global` | `"prod"` |
| `HeraSchema.KeyName` (`KeyName`) | `UPPER_SNAKE_CASE` env/config key name | `"APP_MASTER_KEY"` |
| `HeraSchema.GcpProjectId` (`GcpProjectId`) | Google Cloud project id (6 to 30 chars, starts with a letter) | `"example-proj-01"` |
| `HeraSchema.LogfireProject` (`LogfireProject`) | Logfire project name: 1 to 50 lowercase alphanumerics with single inner hyphens (the Logfire SDK's rule). Not a GCP project id, so use `GcpProjectId` only for GCP | `"billing-api"` |
| `HeraSchema.ErrorSlug` (`ErrorSlug`) | Lowercase kebab-case CLI error slug | `"config-missing-key"` |

### Custom Branded IDs (`HeraSchema.brandedId`)

`HeraSchema.brandedId(brandName, pattern, meta?)` takes the brand name, a `RegExp` the whole string must match, and optional `{ identifier, title, description, examples }` annotations. The built-in IDs above are all made this way.

```ts
import { HeraSchema } from "@sibylline-labs/hera";

export const OrderId = HeraSchema.brandedId("OrderId", /^ord_[0-9A-HJKMNP-TV-Z]{26}$/u, {
  description: "Prefixed ULID order identifier (ord_<ULID>)",
});
export type OrderId = typeof OrderId.Type;

const id = OrderId.make("ord_01HZX8VQXZ9K0M1N2P3Q4R5S6T");
```

`make` throws and `makeEffect` fails with a value-stripped `HeraSchemaError` on input that does not match the pattern. Neither reads `{ disableChecks: true }`, so no option mints an unchecked id.

### Minting IDs (`mintPrefixed`, `mintUlid`, `ulidFrom`)

`mintPrefixed(prefix, nowMs?)` returns a fresh `<prefix>_<ULID>`; the prefix excludes the underscore. It returns a plain string, so brand it with your own schema:

```ts
import { HeraSchema, mintPrefixed } from "@sibylline-labs/hera/schema";

const LeaseId = HeraSchema.brandedId("LeaseId", /^lease_[0-9A-HJKMNP-TV-Z]{26}$/u);

export const newLeaseId = (nowMs?: number) => LeaseId.make(mintPrefixed("lease", nowMs));
```

- `mintUlid(nowMs?)` returns a bare `Ulid`: 48 bits of milliseconds, then 80 random bits. Ids minted in the same millisecond have no order between them.
- `ulidFrom(ms, bytes)` is deterministic. The random part is the first 80 bits of `bytes`, big-endian, so bytes from a digest name the same content the same way every time. It throws `RangeError` on fewer than ten bytes.

### Value-Stripping Decoding (`HeraSchema.decode`, `HeraSchema.decodeResult`)

Standard schema libraries often include the rejected input value in error messages (e.g., `Expected OrgId, actual "sk_live_secret..."`), risking credential leaks in logs or HTTP 400 responses. `HeraSchema.decode` and `HeraSchema.decodeResult` strip rejected values and emit only `{ path, expected, code, message }`:

```ts
import * as Schema from "effect/Schema";
import { Hera, HeraSchema, OrgId } from "@sibylline-labs/hera";

const PayloadSchema = Schema.Struct({
  orgId: OrgId,
  service: HeraSchema.ServiceName,
});

const parsePayload = Hera.fn("Config.parsePayload")(function* (raw: unknown) {
  // Yields HeraSchemaError on invalid input with zero raw-value echoing
  return yield* Hera.decode(PayloadSchema, raw);
});
```

**Paths go through a union to the leaf.** `Schema.optional(T)`, `Schema.NullOr(T)` and a tagged union report the failing leaf below them: a bad `env` in an optional array of structs is `["observations", 0, "env"]`, not `["observations"]`. The union itself is reported (`AnyOf`) when no member fits the input's type, when nothing below it failed, or when several untagged members could have been meant.

### What a Check May Put in a Path

A check can answer its own path: `{ path: ["window", "end"], issue: "ends before it starts" }`. A string or symbol in it prints only where the schema declares that key; any other prints as `$key`, because it may have come from the input. That covers a record's keys, and everything below `Schema.Unknown`, `Schema.Any` or a leaf. The fields of a `Schema.Class` count as declared, and an array index always prints.

To judge a `Schema.Unknown` field with another schema and keep the names below it, return effect's own issue. It carries the schema it was decoded with, so its declared keys print and its undeclared ones do not:

```ts
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const Payload = Schema.Struct({ actorId: Schema.String });
const decodePayload = Schema.decodeUnknownResult(Payload);

const Event = Schema.Struct({ type: Schema.String, payload: Schema.Unknown }).check(
  Schema.makeFilter((event) => {
    const payload = decodePayload(event.payload);
    // `["payload", "actorId"]`; copying the nested path into `path` would read `["payload", "$key"]`
    return Result.isFailure(payload) ? { path: ["payload"], issue: payload.failure.issue } : undefined;
  }),
);
```

### Strict Decoding for Operator-Authored Config (`HeraSchema.decodeResultStrict`)

The default decoders strip object keys a schema does not declare, which is right for wire contracts. For config an operator writes by hand (YAML policy blocks, profiles), a typo such as `gate:` for `gates:` would vanish silently. `HeraSchema.decodeResultStrict`, `HeraSchema.decodeSyncStrict` and `HeraSchema.decodeUnknownEffectStrict` decode with `onExcessProperty: "error"` instead: each unknown key, at any depth, is one `UnexpectedKey` issue whose path ends in `$key`. Neither the key nor its value is echoed. An empty `Schema.Struct({})` (at root or nested) accepts only `{}` and rejects arrays, primitives, and any excess keys. `Schema.Record` keys are data, so a record still accepts any key.

```ts
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HeraSchema } from "@sibylline-labs/hera";

const Profile = Schema.Struct({ gates: Schema.Array(Schema.String) });

const decoded = HeraSchema.decodeResultStrict(Profile, { gates: [], gate: ["plan-review"] });
if (Result.isFailure(decoded)) {
  // [{ path: ["$key"], code: "UnexpectedKey", expected: "no unexpected keys", message: "Unexpected key in object" }]
  console.error(decoded.failure.issues);
}
```

### Closed Records (`HeraSchema.closedRecord`)

Under Effect's default `onExcessProperty: "ignore"`, `Schema.Record(constrainedKey, value)` silently drops own keys that fail `constrainedKey` without validating their values. `HeraSchema.closedRecord(key, value)` (also exported from `@sibylline-labs/hera/schema`) fails closed on any invalid own enumerable key under every decoder, while leaving nested structs inside `value` governed by the caller's `onExcessProperty` (stripping under `decode*`, rejecting under `decode*Strict`). Non-plain objects fail with `InvalidType`; each invalid key fails with a sanitized `UnexpectedKey` issue whose path ends in `$key` (neither the key nor its value is echoed). Keys are checked through a shallow probe (optional property signatures and `Schema.Unknown` values) run with `onExcessProperty: "error"`, so `Schema.Number`, `Schema.Symbol`, `Schema.Literals`, `Schema.TemplateLiteral`, unions, and checked/branded string keys match Effect's `onExcessProperty: "error"` semantics. Note that Effect v4 compiles JSON Schema from the encoded side of a `decodeTo` link, so `Schema.toJsonSchemaDocument` and `HeraOpenApi.document` emit `{}` for a `closedRecord`.

```ts
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HeraSchema } from "@sibylline-labs/hera/schema";

const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/u));
const Item = Schema.Struct({ count: Schema.Number });
const Catalog = HeraSchema.closedRecord(Slug, Item);

// Nested struct strips `extra`; valid key passes
const ok = HeraSchema.decodeResult(Catalog, { widget: { count: 1, extra: true } });

// Invalid key fails closed with UnexpectedKey at ["$key"]
const bad = HeraSchema.decodeResult(Catalog, { "BAD KEY": { count: 1 } });
if (Result.isFailure(bad)) {
  console.error(bad.failure.issues);
}
```

### Closed Structs (`HeraSchema.closedStruct`)

`Schema.Struct` strips undeclared keys under Effect's default `onExcessProperty: "ignore"`, and `HeraSchema.decodeSyncStrict` refuses them across the whole tree, nested structs included. `HeraSchema.closedStruct(fields)` (also exported from `@sibylline-labs/hera/schema`) sits between the two: it fails closed on any undeclared own enumerable key of that one struct under every decoder, while structs nested in `fields` still follow the caller's `onExcessProperty` (stripping under `decode*`, rejecting under `decode*Strict`). Non-plain objects fail with `InvalidType`; each undeclared key fails with a sanitized `UnexpectedKey` issue whose path ends in `$key` (neither the key nor its value is echoed). Missing and invalid declared fields are reported by the struct itself. As with `closedRecord`, `Schema.toJsonSchemaDocument` and `HeraOpenApi.document` emit `{}` for a `closedStruct`.

```ts
import * as Schema from "effect/Schema";
import { HeraSchema } from "@sibylline-labs/hera/schema";

const Provenance = Schema.Struct({ source: Schema.String });
const Request = HeraSchema.closedStruct({ id: Schema.String, pack: Provenance });

// Nested `pack` strips `extra`; the request itself has no undeclared keys
const ok = HeraSchema.decodeResult(Request, { id: "1", pack: { source: "s", extra: true } });

// An undeclared key on the request fails closed with UnexpectedKey at ["$key"]
const bad = HeraSchema.decodeResult(Request, { id: "1", pack: { source: "s" }, typo: 1 });
```

### Open Structs (`HeraSchema.openStruct`)

`HeraSchema.openStruct(fields)` (also exported from `@sibylline-labs/hera/schema`) is the opposite of `closedStruct`: that one struct keeps the string keys it does not declare, with their values untouched, under every decoder. Use it for a reply you pass on or print whole while checking only the fields you read. Structs around it and structs nested in `fields` still follow the caller's `onExcessProperty`, so nest `openStruct` at each level that should stay open. An undeclared symbol key is not kept: `decode*` strips it and `decode*Strict` refuses it. `Schema.toJsonSchemaDocument` and `HeraOpenApi.document` describe the declared fields and allow additional properties.

```ts
import * as Schema from "effect/Schema";
import { HeraSchema } from "@sibylline-labs/hera/schema";

const Member = HeraSchema.openStruct({ id: Schema.String });
const Reply = Schema.Struct({ member: Member });

// { member: { id: "1", plan: "pro" } }: `plan` is kept, `trace` is stripped
const reply = HeraSchema.decodeResult(Reply, { member: { id: "1", plan: "pro" }, trace: "t" });
```

---

## 2. 3-State Secret & Keyring Configuration (`@sibylline-labs/hera/config`)

In Cloudflare Workers and distributed services, a secret or encryption key can be in one of three states:
1. **`Unconfigured`**: The environment variable is unset or empty. A failed read surfaces as `HeraConfigError` and maps to `503 <key>_unconfigured` (for `LINEAR_WEBHOOK_SECRET`, `linear_webhook_secret_unconfigured`).
2. **`Invalid`**: The environment variable is present but malformed (e.g. wrong hex length, a malformed keyring entry). It maps to `503 <key>_invalid_config`.
3. **`Valid<T>`**: The value is present, stripped of one trailing `\r?\n` (protecting against `echo "..." | cf workers secrets update`), validated, and wrapped in `Redacted<T>`.

### Reading Secrets, 32-Byte Hex Keys & Keyrings

Each reader (`HeraConfig.secret(envKey, schema)`, `HeraConfig.hexKey(envKey, byteLength?)`, `HeraConfig.keyring(envKey, options?)`) can be yielded directly. It reads the `HeraEnv` in context and yields a `Redacted<T>`, failing with `HeraConfigError` when the state is `Unconfigured` or `Invalid`. `HeraConfig.unwrap(redacted)` is synchronous: call it only at the trusted crypto or egress boundary. A keyring is the comma-separated string `v1:<hex>,v2:<hex>`, and the highest version number is the active key.

```ts
import * as Schema from "effect/Schema";
import { Hera, HeraConfig } from "@sibylline-labs/hera";

export const readWorkerSecrets = Hera.fn("Worker.readSecrets")(function* () {
  // 1. Redacted string secret (strips a trailing \n / \r\n automatically)
  const webhookSecret = HeraConfig.unwrap(
    yield* HeraConfig.secret("LINEAR_WEBHOOK_SECRET", Schema.String),
  );

  // 2. 32-byte (64-hex-char) cryptographic key -> Uint8Array(32)
  const masterKeyBytes = HeraConfig.unwrap(yield* HeraConfig.hexKey("APP_MASTER_KEY"));

  // 3. Versioned keyring: the highest version is active
  const keyring = HeraConfig.unwrap(yield* HeraConfig.keyring("APP_KEYRING"));

  return {
    hasWebhookSecret: webhookSecret.length > 0,
    masterKeyLength: masterKeyBytes.byteLength,
    activeVersion: keyring.activeVersion,
    activeKeyLength: keyring.activeKey.byteLength,
    hasPreviousKey: keyring.has("v1"),
  };
});
```

### Moving From One Key to a Keyring (`legacy`)

A service that holds a single unversioned key can adopt `HeraConfig.keyring` before its keyring secret exists. Pass `legacy` with the old key's name: while the keyring slot is unset, a padded standard-base64 value of exactly `byteLength` bytes under `legacy.key` (one trailing `\r?\n` stripped) loads as a one-entry keyring at `legacy.version`, and that entry is active. `byteLength` is required with `legacy`. A set keyring always wins and the legacy key is not read; a set but malformed keyring is `Invalid` and never falls back. A status read from the legacy key carries the legacy key's name as `envKey`, so a malformed legacy value is `Invalid` on it (`503 <legacy key>_invalid_config`); no reason echoes the value. A malformed `legacy` option itself (a `version` that is not `v<N>`, an unsupported `encoding`, a legacy key named like the keyring) is `Invalid` on the keyring key whatever the env holds. Without `legacy` the reader is unchanged.

```ts
import { Hera, HeraConfig } from "@sibylline-labs/hera";

export const readKek = Hera.fn("Accounts.readKek")(function* () {
  const keyring = HeraConfig.unwrap(
    yield* HeraConfig.keyring("LINEAR_TOKEN_KEYRING", {
      byteLength: 32,
      legacy: { key: "LINEAR_TOKEN_KEK", encoding: "base64", version: "v1" },
    }),
  );
  return { activeVersion: keyring.activeVersion };
});
```

To switch over, set the keyring with the same bytes as hex at the same version (`v1:<hex>`), plus any new version; the active key is unchanged for `v1`, so data wrapped under the legacy key stays readable.

### Providing Environment Bindings (`HeraConfig.layer`)

Bind a Cloudflare Worker `env` object or test dictionary to `HeraEnv` with `HeraConfig.layer(env)`:

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera, HeraConfig } from "@sibylline-labs/hera";

const readWebhookSecret = Hera.fn("Worker.readWebhookSecret")(function* () {
  const secret = yield* HeraConfig.secret("LINEAR_WEBHOOK_SECRET", Schema.String);
  return HeraConfig.unwrap(secret).length;
});

export const program = readWebhookSecret().pipe(
  Effect.provide(
    HeraConfig.layer({
      LINEAR_WEBHOOK_SECRET: "whsec_live_example\n",
      APP_MASTER_KEY: "a".repeat(64),
      APP_KEYRING: `v1:${"1".repeat(64)},v2:${"2".repeat(64)}`,
    }),
  ),
);
```

### Logfire Managed Variables With a Code Fallback (`HeraConfig.managedVariables`)

A value that should change without a deploy (a rate limit, a knob) lives in a Logfire managed variable, and the code holds the value used when Logfire cannot answer. `HeraConfig.managedVariables({ token, base })` returns a reader (`base` is required so a read key goes only to the host it was configured for); `get(name, schema, fallback)` reads `GET {base}/v1/variables/{name}/` with the project key, resolves the value the rollout serves (the heaviest of `rollout.labels` and `rollout.latest_weight`, a tie going to `latest`), decodes it through `schema`, and answers `{ value, source: "variable" }`. It never fails: any other outcome answers `{ value: fallback, source: "fallback", reason }`, where `reason` is one of `unconfigured` (no token, a missing/blank `base`, or one [`HeraHttp.bearerOrigin`](cli-and-http.md#may-a-bearer-go-here-herahttpbearerorigin) refuses, such as `http:` off loopback; it never fetches), `unreachable`, `rejected` (a non-2xx other than 404, or a redirect, which is never followed: set `base` to the final host), `absent`, `unparseable` or `invalid` (the schema refused it). No reason carries the token or a response body.

Each name is read once per `ttlMs` (default 60 s, on the Effect `Clock`), a failed read included, so an outage costs one call a minute; the reader holds its settled answers in a [`HeraCache`](caching.md), and reads that miss together each make their own call. Hold one reader per isolate or Durable Object, and log the `reason` when `source` is `fallback`.

`staleIfErrorMs` (off by default; a finite number `>= ttlMs`, else a `RangeError`) keeps a short outage from dropping a value to its code fallback. When a fetch is `unreachable` or `rejected`, the reader answers the name's last good value until it is that old, as `{ value, source: "variable", stale: { ageMs, reason } }`, so you can log it; after that it answers the fallback. Every other reason is an answer and replaces what was held, so a deleted variable reads `absent` at once. The value lives in memory, so an isolate that starts during the outage has none. Never set it on a reader of a value that grants access: a permission you withdrew would keep working for as long as the window, and so would a revoked read key.

```ts
import { Hera, HeraConfig } from "@sibylline-labs/hera";
import { Redacted } from "effect";
import * as Schema from "effect/Schema";

declare const env: { readonly LOGFIRE_READ_TOKEN?: string; readonly LOGFIRE_BASE_URL?: string };

const vars = HeraConfig.managedVariables({
  token: env.LOGFIRE_READ_TOKEN ? Redacted.make(env.LOGFIRE_READ_TOKEN) : undefined,
  base: env.LOGFIRE_BASE_URL,
});
const Limit = Schema.Struct({ capacity: Schema.Number, refillPerSecond: Schema.Number });

export const currentLimit = Hera.fn("Limits.current")(function* () {
  const limit = yield* vars.get("ratelimit_graph_l3", Limit, { capacity: 600, refillPerSecond: 10 });
  return limit.value;
});
```

### Dial Groups (`HeraConfig.dials`)

A Worker's tunable numbers (a batch size, a retry delay, a rate limit) often travel together, so a dial group reads them from one JSON-object managed variable over a code-defaults object. `HeraConfig.dials({ name, defaults, overrides, timeoutMs? })` declares the group; `overrides` is a struct of the group's keys, each optional and bounded, so an out-of-bounds value reads as `invalid`. `read(variables)` answers `{ values, source }`: each key the variable sets replaces its default whole, a key it leaves out keeps it, and an unset, unreadable or refused variable answers every default with `source` set to its `HeraManagedValueReason`. It never fails, and it bounds its own wait (default 1.5 s, sized for request paths) whatever timeout the reader was built with, answering `unreachable` when the time runs out.

`HeraConfig.dialReaders({ ttlMs?, staleIfErrorMs?, timeoutMs?, fetch? })` hands out the readers a group reads through: `reader({ token, base })` returns one `HeraManagedVariables` per `(base, token)`, built on first use, so every group in the isolate shares one cache (one Logfire call per variable per `ttlMs`, default 60 s). `base` is required: a token with no base (or a blank one) answers `unconfigured` and never fetches, so a read key never reaches a host it was not configured for. Hold the `dialReaders()` object at module scope, one per isolate. Nothing here does I/O until the first `read`.

`dialReaders({ staleIfErrorMs })` passes that window to each reader, and a group's reading then carries the same `stale`. A group that stops waiting answers its defaults, so the reader's fetch has to fail first: with the option the reader's default `timeoutMs` is 1 s, under a group's 1.5 s. If you set either one, keep the reader's shorter than every group's. The same rule holds for a `managedVariables` reader you pass to a group or to `Hera.agent`, whose own default is 5 s.

```ts
import { Hera, HeraConfig } from "@sibylline-labs/hera";
import * as Schema from "effect/Schema";

declare const env: { readonly LOGFIRE_READ_TOKEN?: string; readonly LOGFIRE_BASE_URL?: string };

const readers = HeraConfig.dialReaders();
const Positive = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0));
const ingestDials = HeraConfig.dials({
  name: "ingest_dials",
  defaults: { batch: 25, retryMs: 60_000 },
  overrides: Schema.Struct({ batch: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))), retryMs: Schema.optional(Positive) }),
});

export const ingestBatch = Hera.fn("Ingest.batch")(function* () {
  const dials = yield* ingestDials.read(readers.reader({ token: env.LOGFIRE_READ_TOKEN, base: env.LOGFIRE_BASE_URL }));
  return dials.values.batch;
});
```

### Whole-Number Env Values (`HeraConfig.positiveInt`, `HeraConfig.positiveSecondsMs`)

A concurrency cap or a timeout in an env var is not a secret and always has a default. `HeraConfig.positiveInt(raw, fallback)` answers `raw` as a number when it is a positive whole number written in ASCII digits, and `fallback` for anything else: unset, empty, zero, a sign, a decimal point, an exponent, a space, a trailing newline, or a value past `Number.MAX_SAFE_INTEGER`. A typo therefore never turns a bound into zero, `NaN` or no bound. `HeraConfig.positiveSecondsMs(raw, fallbackSeconds)` applies the same rule to a value in seconds and answers milliseconds; its fallback is in seconds too.

Both take the env value itself and answer a plain number. Neither reports that a value was refused, and `fallback` is returned unchecked. Neither sets an upper limit: apply your own `Math.min` when a large value would do harm, such as a timer delay past 2,147,483,647 ms, which JavaScript timers cannot hold.

```ts
import { HeraConfig } from "@sibylline-labs/hera";

declare const env: { readonly BATCH_CONCURRENCY?: string; readonly BATCH_TIMEOUT?: string };

export const concurrency = HeraConfig.positiveInt(env.BATCH_CONCURRENCY, 8);
export const timeoutMs = HeraConfig.positiveSecondsMs(env.BATCH_TIMEOUT, 60); // 60_000 when unset
```

`/config` loads `effect`. A module on a CLI's start-up path can import `positiveInt` and `positiveSecondsMs` from `@sibylline-labs/hera/config/positive-int`, a single file that imports nothing.

## 3. Wire Contracts Live Outside the Framework

Hera carries no product wire contract. Versioned contracts that services share on the wire (a graph
ingest, a yak submission, a gate receipt) belong in a package of their own that takes
`@sibylline-labs/hera` and `effect` as peer dependencies and decodes with the `HeraSchema` decoders
above:

```ts
import * as Schema from "effect/Schema"
import { decodeUnknownSync, OrgId } from "@sibylline-labs/hera/schema"

export const WIDGET_CONTRACT_VERSION = "1.0.0" as const
export const WidgetSchema = Schema.Struct({
  schema_version: Schema.Literal(WIDGET_CONTRACT_VERSION),
  org_id: OrgId,
  name: Schema.String,
})

const widget = decodeUnknownSync(WidgetSchema)({ schema_version: "1.0.0", org_id: "org_01HZY3N8Q2W5K7M9P1R3T5V7X9", name: "w" })
```
