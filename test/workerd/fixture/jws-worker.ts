import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { HeraConfig, HeraJws } from "../../../src/index.js"

type Env = { readonly ISSUER_KEYRING?: string; readonly APP_PRIVATE_KEY?: string }

const appJwt = (env: Env, iss: string) =>
  HeraJws.rs256JwtSigner(HeraConfig.secret(env, "APP_PRIVATE_KEY", Schema.String), { lifetimeSeconds: 600 }).pipe(
    Effect.flatMap((signer) => signer.sign({ iss })),
    Effect.map((jwt) => Response.json({ jwt: Redacted.value(jwt) })),
    Effect.catch((error) => Effect.succeed(Response.json({ code: error.errorCode, reason: error.reason }, { status: 503 })))
  )

// `/app` answers an RS256 JWT whose issuer is the request body. Any other path signs the body under the
// ring in `ISSUER_KEYRING`, and answers the token beside the set that verifies it.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const payload = await request.text()
    if (new URL(request.url).pathname === "/app") return Effect.runPromise(appJwt(env, payload))
    return Effect.runPromise(
      HeraJws.signer(HeraConfig.keyring(env, "ISSUER_KEYRING")).pipe(
        Effect.flatMap((signer) =>
          Effect.map(signer.sign({ payload, typ: "JWT" }), (jws) => Response.json({ jws, jwks: signer.jwks }))
        ),
        Effect.catch((error) => Effect.succeed(Response.json({ code: error.errorCode, reason: error.reason }, { status: 503 })))
      )
    )
  },
} satisfies ExportedHandler<Env>
