import * as Effect from "effect/Effect"
import { HeraConfig, HeraJws } from "../../../src/index.js"

// Signs the request body under the ring in `ISSUER_KEYRING`, and answers the token beside the set
// that verifies it.
export default {
  async fetch(request: Request, env: { readonly ISSUER_KEYRING: string }): Promise<Response> {
    const payload = await request.text()
    return Effect.runPromise(
      HeraJws.signer(HeraConfig.keyring(env, "ISSUER_KEYRING")).pipe(
        Effect.flatMap((signer) =>
          Effect.map(signer.sign({ payload, typ: "JWT" }), (jws) => Response.json({ jws, jwks: signer.jwks }))
        ),
        Effect.catch((error) => Effect.succeed(Response.json({ code: error.errorCode, reason: error.reason }, { status: 503 })))
      )
    )
  },
} satisfies ExportedHandler<{ readonly ISSUER_KEYRING: string }>
