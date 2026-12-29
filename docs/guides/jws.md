# Signed Tokens: `HeraJws`

`HeraJws` (`src/core/jws/`, exported from `@sibylline-labs/hera` and `/core`) signs compact ES256 JWS tokens under the current version of a [`HeraConfig.keyring`](schema-and-config.md#2-3-state-secret--keyring-configuration-sibylline-labsheraconfig), and gives the public key set that verifies them. It runs on WebCrypto and adds no dependency.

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

## 4. Verifying

Hera has no verify. A relying party uses its own JOSE library with the published set, and must pin `alg` to `ES256` and check `iss`, `aud`, `exp` and `typ`.
