# Caching (`HeraCache`)

`HeraCache` (`src/core/cache/`, exported from `@sibylline-labs/hera` and `@sibylline-labs/hera/core`) is a keyed TTL cache held in memory, one per isolate or Durable Object. It holds settled answers only, never a running lookup, so no caller ever waits on another caller's work; it adds the failure policy, optional [stale windows](#serving-stale-answers), LRU eviction and `Hera.fn` spans. It does no I/O of its own: every value comes from the `lookup` you give it, or from a [`store`](#a-second-tier-store) behind it.

```ts
import { HeraCache } from "@sibylline-labs/hera"
import * as Effect from "effect/Effect"

declare const fetchTeamId: (orgAndKey: string) => Effect.Effect<string, "not_found">

const teams = HeraCache.make({
  ttlMs: 5 * 60_000, // a value is held five minutes
  negativeTtlMs: 30_000, // a `not_found` is held thirty seconds (default: ttlMs)
  maxEntries: 1_000, // default HeraCache.DEFAULT_MAX_ENTRIES (10 000)
  lookup: fetchTeamId,
})

// The tenant is part of the key: a lookup may not read the caller's services.
export const teamId = (orgId: string, key: string) => teams.get(`${orgId}:${key}`)
```

| Member | Returns | Does |
|---|---|---|
| `HeraCache.make(options)` | `HeraCacheInstance<K, V, E>` | builds the cache synchronously; throws `RangeError` for an option out of range |
| `get(key, { scheduleRefresh? })` | `Effect<V, E>` | the held answer, or the caller's own lookup of `key` |
| `invalidate(key)` | `Effect<void>` | drops `key`; a lookup already running still answers its caller and is held when it settles |
| `clear()` | `Effect<void>` | drops every key |

## Semantics

| Case | What the cache does |
|---|---|
| Hit within `ttlMs` | answers the held value; no lookup. The TTL runs from when the lookup **completed** |
| Concurrent misses on one key | each runs `lookup` in its own fiber; the last to settle is held. There is no single flight: on Workers each request is its own I/O context, and a request resumed from another request's lookup keeps running in that request's context, so its later I/O dies with it and the runtime cancels it as hung |
| Typed failure `E` | held for `negativeTtlMs` (default `ttlMs`), then looked up again; `negativeTtlMs: 0` holds none |
| Defect, or the lookup interrupted (its caller interrupted) | never held; the next `get` looks up again |
| At `maxEntries` | a hit refreshes recency; an insert past the cap evicts the least recently used entry |
| Isolate restart | the cache starts empty; nothing is persisted unless you give it a `store` |

Options: `ttlMs` is a positive finite number, `negativeTtlMs` a finite number `>= 0`, and `maxEntries` a positive safe integer. `staleMs` and `staleIfErrorMs` are finite numbers `>= ttlMs`.

**A lookup is a function of its key alone.** Its type is `(key: K) => Effect<V, E>` with no services, because a held answer is served to every later caller: a lookup that read `HeraTenantCtx` would hand one tenant's answer to another. An optional read (`Effect.serviceOption`, a `Hera.fn` span inside the lookup) still sees the calling fiber's. Put the tenant (org id) in the key, and close over clients and tokens when you build the cache.

**Keys compare as `effect/Equal` does**: strings and numbers by value, plain objects by reference. Key by a string such as `` `${orgId}:${kind}:${name}` ``.

## Serving stale answers

By default a success is gone at `ttlMs`. Two options keep it longer, each counted from when its lookup settled:

| Option | Between `ttlMs` and the window | Past the window |
|---|---|---|
| `staleMs` | answers the old success at once, and refreshes it behind the caller through `scheduleRefresh` | looks up in the foreground |
| `staleIfErrorMs` | looks up in the foreground, and answers the old success if that fails with `E` | the failure reaches the caller |

**Never set either on a check that grants access.** A session, token, key, role or permission lookup must fail when its source does: a stale answer there keeps a revoked credential working for as long as the window. Stale serving is for values that are safe to be late, such as a flag, a setting or a display name.

```ts
import { HeraCache } from "@sibylline-labs/hera"
import * as Effect from "effect/Effect"

declare const fetchLimits: (orgId: string) => Effect.Effect<{ readonly seats: number }, "unavailable">

const limits = HeraCache.make({
  ttlMs: 60_000,
  negativeTtlMs: 10_000, // while the source is down, look it up once every ten seconds
  staleMs: 5 * 60_000,
  staleIfErrorMs: 60 * 60_000,
  onStaleServe: ({ key, ageMs, reason }) =>
    Effect.logWarning("limits.stale").pipe(Effect.annotateLogs({ key, ageMs, reason })),
  lookup: fetchLimits,
})

/** `ctx` belongs to one request, so the scheduler is passed per call. */
export const seats = (orgId: string, ctx: { waitUntil(promise: Promise<unknown>): void }) =>
  limits.get(orgId, { scheduleRefresh: (task) => ctx.waitUntil(Effect.runPromise(task)) })
```

- **A refresh needs a scheduler.** Pass one to `get`, or to `make` where one outlives the call, as a Durable Object's `this.ctx` does. With neither, a call inside `staleMs` looks up in the foreground, because a promise nobody keeps alive dies with the response.
- **One refresh at a time.** A scheduled refresh holds off the next one for 30 seconds or until it settles. Nobody waits on it, so this is not a shared flight, and a refresh that died with its request is tried again.
- **A failed refresh keeps the old success.** The failure is held for `negativeTtlMs`, and no other refresh is scheduled until then.
- **An outage costs one lookup per `negativeTtlMs`.** While a failure is held, `staleIfErrorMs` answers the old success with no lookup. With `negativeTtlMs: 0` every call looks up first.
- **Only a typed failure is shielded.** A defect or an interruption reaches the caller, and a defect in a refresh fails the scheduled task. A lookup that throws instead of failing with `E` gets no shield, so give the call a typed error.
- **`onStaleServe`** runs in the caller's fiber before each stale answer, with `{ key, ageMs, reason, error? }`. `reason` is `swr` or `error`. `error` is the typed failure: always there on `error`, and on `swr` while a failed refresh is held. Keep it quick.
- **`invalidate`** drops the old success too, even while a lookup that would have been shielded by it is running.

## A second tier (`store`)

`store` is a slower tier the cache reads when it holds nothing for a key, and writes after each successful lookup. An entry it answers keeps its own `storedAt`, so it is fresh, stale or gone as it would be in memory. Failures are never stored. In a Durable Object, [`HeraDurableCache.tiered`](durable-objects.md#13-cached-values-that-outlive-the-isolate-heradurablecache) builds a cache over the object's SQLite. To write another, implement `HeraCacheStore<K, V>` (`get`, `set`, `delete`, `clear`); its effects cannot fail, so it decides what an unreachable tier means.

## Testing

`get` reads the Effect `Clock`, so `HeraTest.advanceClock` expires entries in tests:

```ts
import { Hera, HeraCache } from "@sibylline-labs/hera"
import { HeraTest } from "@sibylline-labs/hera/testing"
import * as Effect from "effect/Effect"

let lookups = 0
const cache = HeraCache.make({ ttlMs: 60_000, lookup: (key: string) => Effect.sync(() => (lookups++, key.length)) })

export const expiry = HeraTest.runTest(
  Hera.fn("Cache.expiry")(function* () {
    yield* cache.get("ab") // lookups === 1
    yield* HeraTest.advanceClock("59 seconds")
    yield* cache.get("ab") // still 1: held
    yield* HeraTest.advanceClock("1 second")
    yield* cache.get("ab") // 2: expired and looked up again
  })(),
  HeraTest.layer()
)
```

## In Hera

`HeraConfig.managedVariables` holds each variable's read in a `HeraCache` keyed by name ([schema and config](schema-and-config.md)), so a variable costs one Logfire call per TTL once held; misses that overlap each make their own call.
