# External Clients: other people's apps on your API

Someone else builds a front end for your service. Their page calls your API from its own origin, signs your users in, and can be stopped by you at any moment. These five pieces are what that takes:

| Export | From | What it does |
|---|---|---|
| `exactOriginCors` | `@sibylline-labs/hera/edge` | reflects a caller's origin only once a registry knows it, on every exit |
| `originFreeEdgeCache` | `@sibylline-labs/hera/edge` | one stored copy of public data, with nothing of the caller in it |
| `HeraOidc` | `@sibylline-labs/hera`, `/core` | checks a JWT someone else signed ([guide](jws.md#4-verifying-heraoidc)) |
| `ClientRegistry` | `@sibylline-labs/hera/oauth` | a Durable Object per app: lifecycle, contact proof, daily quota, origins |
| `OAuthGrants` | `@sibylline-labs/hera/oauth` | a Durable Object per user: PKCE codes, grants, rotating refresh tokens, `jti` replay |

Hera holds the state and the rules. Your Worker keeps the routes, the pages, the signing of access tokens and the mailer.

---

## 1. The two objects

Extend each class with your own choices. Nothing that widens access has a default: the jurisdiction, the scopes, the quotas and the key for contact codes are all yours to name.

```ts
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { AppOrigin, exactOriginCors, originFreeEdgeCache } from "@sibylline-labs/hera/edge"
import { ClientRegistry, type HeraClientObjects, OAuthGrants } from "@sibylline-labs/hera/oauth"

interface Env {
  readonly REGISTRY: DurableObjectNamespace<Registry>
  readonly GRANTS: DurableObjectNamespace<Grants>
  readonly CONTACT_CODE_KEY?: string
}

const Scope = Schema.Literals(["orders:read", "orders:write"])
const Details = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(64)),
  contactEmail: Schema.String.check(Schema.isMaxLength(254)),
  origins: Schema.Array(AppOrigin).check(Schema.isMaxLength(5)),
  redirectUris: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(Schema.isMaxLength(5)),
})

const objects = (env: Env): HeraClientObjects => ({
  registry: env.REGISTRY,
  grants: env.GRANTS,
  jurisdiction: "us",
})

export class Registry extends ClientRegistry.configure<Env, typeof Details, "read" | "checkout">({
  service: "clients",
  details: Details,
  contactOf: ({ contactEmail }) => contactEmail,
  originsOf: ({ origins }) => origins,
  quotas: { read: 10_000, checkout: 200 },
  objects,
  otpKey: (env) => (env.CONTACT_CODE_KEY === undefined ? undefined : Redacted.make(env.CONTACT_CODE_KEY)),
  sendNotice: ({ kind, clientId }) => Effect.logInfo("tell the contact", { kind, clientId }),
}) {}

export class Grants extends OAuthGrants.configure<Env, typeof Scope.Type>({
  service: "clients",
  scope: Scope,
  assertionWindowMs: 6 * 60_000,
}) {}
```

Every method answers a `HeraRpcResult`. The examples from here on use the names above. Reach the objects through the typed clients, which pin the jurisdiction, name the object, try once and keep the [codes](#6-errors):

```ts no-check
const app = (env: Env, clientId: string) => ClientRegistry.client<typeof Details, "read" | "checkout">(objects(env), env, clientId)
const user = (env: Env, userId: string) =>
  OAuthGrants.user<typeof Scope.Type>({ namespace: env.GRANTS, jurisdiction: "us", env }, userId)
```

The ids you pass become object names, so take a user id from a verified session and never from a request body. The objects check what belongs to whom. They do not check who is asking.

On local workerd, which has no jurisdictions, set `HERA_LOCAL_WORKERD=1` in `.dev.vars`. Never set it on a deployed Worker.

---

## 2. An app's life

```
pending_contact ──redeemCode──▶ active ◀──reinstate── suspended
      ▲                          │  └────suspend──────────▲
      └───── a new contact ──────┘
any of them ──retire / purge──▶ deleted_retired   (for good)
```

| Method | Who calls it | Notes |
|---|---|---|
| `register`, `read`, `update` | the owner | `update` with a new contact address goes back to `pending_contact` |
| `issueCode`, `redeemCode`, `withdrawCode` | the owner | see below |
| `standing`, `credentials`, `spend`, `addHolder` | your gateway and authorization server | asking about an unknown app stores nothing |
| `suspend`, `reinstate`, `purge` | your operator | repeating one changes nothing |
| `retire` | the owner | `evenUnknown: true` holds an id whose registration is still on its way |

A retired app keeps its status and nothing else. Its id can never be registered again, so nobody inherits its standing. Retiring also tells the grants object of every person written down with `addHolder`, from a job that runs until each has answered. One that fails is asked again a minute later, behind all the others, and the job logs `oauth.retire_failed` with how many failed.

**The details' two forms.** `configure` and `client` take the schema itself, `typeof Details`. `register` and `update` are sent the details as it encodes them, so an origin is a plain string and a `Schema.DateFromString` an ISO string. `read`, `credentials`, your `contactOf` and the other callbacks get them decoded. They are stored as JSON, and details that would not read back (`Infinity`, say) are refused with a 400. Should a later schema refuse what an older one stored, `purge` and `retire` still end that app. Decoded details have to cross RPC, which carries plain data and a `Date`, and refuses a class instance such as a `URL`.

**The contact code.** `issueCode` answers `{ id, code, to }` for your Worker to send. Never pass it back to the owner, since knowing the code is the proof. If the mail cannot be sent, call `withdrawCode({ id })`. A code works once, for five minutes and five guesses, and one app is sent ten an hour at most (`codesPerHour`). Cap how many apps one owner may register, or the hourly limit is only per app.

**The day's quota.** `spend({ kind })` counts one call and answers `ok`, `warning` (from 80%) or `exhausted` (the last one). The next is refused with a 429 and the seconds until midnight UTC. The first call over the 80% line owes the contact a notice, once in 24 hours. `sendNotice` runs from a job and is tried again each hour for a day, so an outage of your mailer fails no call.

---

## 3. Letting a page read the reply

```ts no-check
export const door = (env: Env) =>
  exactOriginCors({
    isRegistered: (origin) => ClientRegistry.originStanding(objects(env), env, origin),
    methods: ["GET", "POST"],
    requestHeaders: ["authorization", "content-type"],
    exposeHeaders: ["retry-after"],
  })

export const publicRead = (request: Request, env: Env, ctx: ExecutionContext, upstream: () => Promise<Response>) =>
  door(env).respond(
    request,
    Effect.promise(() => originFreeEdgeCache.readThrough({ url: request.url, seconds: 60, ctx }, upstream))
  )
```

- `respond` answers a preflight itself and dresses whatever `serve` answers: a 200, a refusal, or the 503 it makes of a defect (`onDefect` is told the cause). Turn your typed failures into replies before you hand them over.
- An origin nobody registered gets the same reply without `Access-Control-Allow-Origin`. So does everyone when the registry fails.
- `originStanding` asks the apps themselves, so a suspended app's origin is shut from the next question. One that was just activated or reinstated opens a moment later, once a job has listed it. Holding its answer in a [`HeraCache`](caching.md) saves calls and delays a suspension by as long as you hold it. That includes the cache's stale windows: with `staleIfErrorMs`, a registry that fails is answered from an old yes.
- `http://localhost` is refused unless you pass `allowLoopback: true`. Do that only where a developer's own machine should reach you.
- `Access-Control-Allow-Credentials` is always removed. External apps send a bearer token and no cookie.

**Why the cache must not know the origin.** Cloudflare's cache ignores `Vary: Origin`. A reply stored with `Access-Control-Allow-Origin: https://a.example` is served to `b.example` as it is. `readThrough` stores a reply rebuilt from the body and its content type, and `respond` names the caller afterwards. Keep that order. Use `readThrough` only for data that is the same for everyone: it cannot tell a private body from a public one.

---

## 4. Signing a user in

The authorization server makes the code and the tokens, and gives the grants object only their hashes.

```ts no-check
import { fn, sha256Hex } from "@sibylline-labs/hera/core"

const secret = () => crypto.randomUUID() + crypto.randomUUID()

/** After the user agreed, and the request's `code_challenge_method` was seen to be `S256`. */
export const consent = fn("Auth.consent")(function* (
  env: Env,
  userId: string,
  asked: { clientId: string; redirectUri: string; challenge: string }
) {
  yield* app(env, asked.clientId).addHolder({ holder: userId })
  const code = secret()
  yield* user(env, userId).storeCode({ ...asked, code: yield* Effect.promise(() => sha256Hex(code)), scopes: ["orders:read"] })
  return code
})

/** The token endpoint. `granted` is when to sign an access token. */
export const exchange = fn("Auth.exchange")(function* (
  env: Env,
  userId: string,
  form: { code: string; clientId: string; redirectUri: string; verifier: string }
) {
  const standing = yield* app(env, form.clientId).standing({})
  if (standing?.status !== "active") return { error: "invalid_grant" as const }
  const refresh = secret()
  const [code, next] = yield* Effect.promise(() => Promise.all([sha256Hex(form.code), sha256Hex(refresh)]))
  const answer = yield* user(env, userId).redeem({ ...form, code, next })
  return answer.outcome === "granted" ? { refresh, scopes: answer.scopes } : { error: "invalid_grant" as const }
})
```

Your code has to say whose it is, so that the token endpoint can find the user's object. Put the user id in the code and the refresh token, beside the secret.

- `redeem` takes the PKCE verifier and works out its S256 itself. A `plain` challenge has no way in.
- A wrong verifier, client or redirect address is `refused`. It spends nothing and ends nothing, even when the code or token was used before. Answer `invalid_grant` to both `refused` and `reused`, and do not say which.
- A code or refresh token used twice was copied. The answer is `reused`, and the whole grant ends with every token that came of it. A used refresh token is remembered for as long as its grant lives, and a used code for about a day. Two overlapping calls count as two uses, so a client must not retry a refresh it did not hear back from.
- A grant says nothing of whether its app may still work. Ask `standing` before every token you sign, as above.
- An access token you signed stays good until it expires. Keep it short: that is how long a revocation takes to be complete.

**Connected apps.** `listGrants({})` answers the grants that can still be used, newest first, 200 at most: `{ grantId, clientId, scopes, createdAt }`. `revokeGrant({ grantId })` ends one, its refresh tokens and any unused code of that app in one transaction. `revokeClient({ clientId })` ends all of one app's. After either, the user may agree again. `close({})` is for an account that is gone.

**A server app** that proves itself with `private_key_jwt`: check the assertion with [`HeraOidc.checkJwt`](jws.md#4-verifying-heraoidc), then spend its `jti` in the `client:` object.

```ts no-check
export const firstUse = fn("Auth.firstUse")(function* (
  env: Env,
  clientId: string,
  assertion: { jti: string; exp: number },
  toleranceMs: number
) {
  const jti = yield* Effect.promise(() => sha256Hex(assertion.jti))
  const used = OAuthGrants.client({ namespace: env.GRANTS, jurisdiction: "us", env }, clientId)
  return (yield* used.spendAssertion({ jti, expiresAt: assertion.exp * 1000 + toleranceMs })).first
})
```

An assertion that would outlive `assertionWindowMs` is refused, because its `jti` would be forgotten while it still passed. Set the window to the longest life you accept and the tolerance at both ends.

---

## 5. Adding your own

Both classes are ordinary `KeyedDurableObject`s. A subclass can add methods, and kinds of object through its own `key` codec. To add a job, spread the ones it has:

```ts no-check
const Base = OAuthGrants.configure<Env, typeof Scope.Type>({ service: "clients", scope: Scope, assertionWindowMs: 360_000 })

export class AuditedGrants extends Base {
  static override readonly jobs = { ...Base.jobs, audit: (_now: number) => Effect.succeed(null) }
}
```

`migrations` replaces Hera's, for an object that already has storage. Yours must create the tables of `ClientRegistry.migrations` or `OAuthGrants.migrations` with the same columns. To add a table to a new object, spread Hera's list and take the next version.

---

## 6. Errors

Both objects refuse with `ClientAccessCodes`, listed in [ERRORS.md](../ERRORS.md#external-client-codes-clientaccesscodes). A typed client keeps them. A store that fails is a 503 to the caller, and an `oauth.failed` line with the operation and the error's class name.

Log lines carry ids and never a value: `client.registered@1`, `client.activated@1`, `client.suspended@1`, `client.reinstated@1`, `client.retired@1`, `client.quota_warned@1`, `client.quota_exhausted@1`, `oauth.grant_reused`, `oauth.code_locked`, `oauth.notice_failed`, `oauth.retire_failed`.
