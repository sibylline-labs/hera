# Signed Tokens: `HeraJws` and `HeraOidc`

`HeraJws` (`src/core/jws/`, exported from `@sibylline-labs/hera` and `/core`) signs compact ES256 JWS tokens under the current version of a [`HeraConfig.keyring`](schema-and-config.md#2-3-state-secret--keyring-configuration-sibylline-labsheraconfig), and gives the public key set that verifies them. It runs on WebCrypto and adds no dependency.

To check a token someone else signed, use [`HeraOidc`](#4-verifying-heraoidc). To sign a short-lived RS256 JWT with an RSA key someone else issued, such as a GitHub App's, use [`HeraJws.rs256JwtSigner`](#5-rs256-jwts-from-a-pem-herajwsrs256jwtsigner).

## 1. Usage

```ts
import * as Effect from "effect/Effect"
import { Hera, HeraJws } from "@sibylline-labs/hera"

type Env = { readonly ISSUER_KEYRING?: string }

export const issueToken = Hera.fn("Issuer.issueToken")(function* (env: Env, claims: Record<string, unknown>) {
  const signer = yield* HeraJws.signer(Hera.keyring(env, "ISSUER_KEYRING"))
  return yield* signer.sign({ payload: JSON.stringify(claims), typ: "JWT" })
})

// The body of `/.well-known/jwks.json`
export const publicKeys = (env: Env) =>
  HeraJws.signer(Hera.keyring(env, "ISSUER_KEYRING")).pipe(Effect.map((signer) => signer.jwks))
```

- `signer.sign({ payload, typ })` answers `header.payload.signature`. The protected header is `{ alg: "ES256", kid, typ }`.
- `payload` is signed as its UTF-8 bytes, unchanged. Hera adds and checks no claim: set `iss`, `aud`, `iat` and `exp` yourself, and validate them before you sign. If a verifier rebuilds the payload, pass canonical JSON.
- `signer.jwks` is `{ keys }`, one public key per version: `kty`, `crv`, `x`, `y`, `kid`, `alg`, `use`.
- `signer.kid` is the version that signs.

Build the signer where you use it. It holds imported keys, so do not keep one at module scope: a rotated secret would not be read.

## 2. The keyring

Each entry is `v<N>:<hex>`, where the hex is a P-256 private key as PKCS#8 DER. This prints a new one:

```ts
import { generateKeyPairSync } from "node:crypto"

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
const der = privateKey.export({ type: "pkcs8", format: "der" })
process.stdout.write(`v1:${der.toString("hex")}`) // pipe it into the secret store
```

The highest version signs, and `kid` is its version string (`"v2"`). To rotate, add an entry with a higher version. Tokens signed before then still verify, because every version stays in the set. Remove an old entry once its last token has expired. A verifier that caches the set must fetch it again when it meets a `kid` it does not know, since a new version signs from the moment it is deployed.

Give each issuer its own keyring, so a token from one never verifies as another's.

## 3. Errors

`signer` and `sign` fail with `HeraConfigError`, which `HeraError.fromConfigError` maps to a 503:

| `status` | When | Code |
|---|---|---|
| `unconfigured` | the secret is unset or empty | `<key>_unconfigured` |
| `invalid` | the keyring is malformed, any entry is not a P-256 PKCS#8 key, or the runtime refused to sign | `<key>_invalid_config` |

One bad entry fails the whole signer, even when it is not the one that signs: a set without it would refuse tokens it signed. The reason names the secret and the version. It never holds key material, and the runtime's own error is not attached.

## 4. Verifying: `HeraOidc`

`HeraOidc` checks a JWT someone else signed: an identity provider's token, or an assertion from an app that registered its key.

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraHttp, HeraOidc } from "@sibylline-labs/hera"

const issuers = HeraOidc.makeKeySets({
  lookup: (jwksUri) =>
    HeraHttp.request({ url: jwksUri, schema: HeraOidc.KeySet, redirect: "refuse", timeoutMs: 5_000 }).pipe(
      Effect.map(({ data }) => data)
    ),
  ttlMs: 10 * 60_000,
  againAfterMs: 30_000,
  maxEntries: 50,
})

export const signedInAs = (token: string) =>
  issuers
    .check("https://login.example/.well-known/jwks.json", token, {
      claims: Schema.Struct({ email: Schema.String }),
      algorithms: ["RS256"],
      issuer: "https://login.example",
      audience: "https://api.example",
      required: ["exp", "sub"],
      toleranceMs: 30_000,
    })
    .pipe(Effect.map(({ claims, registered }) => ({ userId: registered.sub, email: claims.email })))
```

- Every rule is required. An empty algorithm list, issuer or audience, or a `toleranceMs` over five minutes, dies with a `RangeError`, so an unset env value becomes a 503 and never a token that passes.
- A refusal is `"unknown_key"` or `"refused"`, and says nothing of the token. A failed `lookup` fails with its own error.
- `checkJwt(token, keys, rules)` is the same check against keys you already hold.
- `makeKeySets` holds each set for `ttlMs`. A token that names a key the set lacks causes one new lookup per `againAfterMs`, however many arrive together. If that lookup fails, the held keys stay.
- Hold `makeKeySets` at module scope, where it lasts as long as the isolate. Take the key set's address from configuration and never from the token, and make it `https`: whoever can change the keys on the way can sign as the issuer.
- A token with no `exp` is always refused, named in `required` or not. `nbf` is checked when it is present.
- `audience` is one of the token's audiences. If it must be the only one, check `registered.aud`.

## 5. RS256 JWTs from a PEM: `HeraJws.rs256JwtSigner`

A GitHub App proves who it is with a JWT signed by its RSA private key, and exchanges that for an installation token:

```ts
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { Hera, HeraHttp, HeraJws } from "@sibylline-labs/hera"

type Env = { readonly GITHUB_APP_ID: string; readonly GITHUB_APP_PRIVATE_KEY?: string }

const InstallationToken = Schema.Struct({ token: Schema.String })

export const installationToken = Hera.fn("Github.installationToken")(function* (env: Env, installationId: number) {
  const key = Hera.secret(env, "GITHUB_APP_PRIVATE_KEY", Schema.String)
  const signer = yield* HeraJws.rs256JwtSigner(key, { lifetimeSeconds: 600 })
  const jwt = yield* signer.sign({ iss: env.GITHUB_APP_ID })
  const reply = yield* HeraHttp.post(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    headers: {
      authorization: Redacted.make(`Bearer ${Redacted.value(jwt)}`),
      accept: "application/vnd.github+json",
      "user-agent": "my-service",
    },
    timeoutMs: 10_000,
    maxBytes: 65_536,
    schema: InstallationToken,
  })
  return Redacted.make(reply.data.token)
})
```

- **The key** is one unencrypted PEM block of an RSA key of 2048 bits or more: PKCS#1 (`BEGIN RSA PRIVATE KEY`, the file GitHub gives you) or PKCS#8 (`BEGIN PRIVATE KEY`). Newlines may be LF, CRLF, or the characters `\n` that some secret stores write.
- **The token** has the header `{ alg: "RS256", typ: "JWT" }` and the claims `iat`, `exp` and `iss`. It is a bearer credential until `exp`, so `sign` answers it as `Redacted<string>`.
- **The window** comes from Effect's `Clock`. `iat` is `clockSkewSeconds` (default 60) before now, for a verifier whose clock is behind. `exp` is `lifetimeSeconds` after `iat`, so `exp - iat` never passes the cap you set. GitHub's cap is 10 minutes: `600` with the default skew is good for 9 minutes from now.
- **A bad option** throws `RangeError` when you make the signer: `lifetimeSeconds` must be a positive whole number, and `clockSkewSeconds` a whole number from 0 to below it.
- **A failure** is `HeraConfigError`, with the statuses and codes of [section 3](#3-errors). `invalid` means the secret is not such a key, or the runtime refused to sign. The reason names the secret and holds no key material, and the runtime's own error is not attached.

Making a signer imports the key, so sign with one signer where you need several tokens. As above, do not keep one at module scope.
