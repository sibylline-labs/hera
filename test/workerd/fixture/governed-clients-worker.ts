import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { HeraOidc } from "../../../src/core/jws/index.js"
import { AppOrigin, exactOriginCors, readThrough } from "../../../src/server/edge/index.js"
import { ClientRegistry, type HeraClientObjects, OAuthGrants } from "../../../src/server/oauth/index.js"

interface Env {
  readonly REGISTRY: DurableObjectNamespace<Registry>
  readonly GRANTS: DurableObjectNamespace<Grants>
  readonly OTP_KEY: string
  readonly HERA_LOCAL_WORKERD: string
}
const objects = (env: Env): HeraClientObjects => ({ registry: env.REGISTRY, grants: env.GRANTS, jurisdiction: "eu" })

const Details = Schema.Struct({ contact: Schema.String, origins: Schema.Array(AppOrigin), since: Schema.DateFromString })

export class Registry extends ClientRegistry.configure<Env, typeof Details, "read">({
  service: "workerd-registry",
  details: Details,
  contactOf: ({ contact }) => contact,
  originsOf: ({ origins }) => origins,
  quotas: { read: 10 },
  objects,
  otpKey: (env) => Redacted.make(env.OTP_KEY),
  sendNotice: () => Effect.void,
}) {}

export class Grants extends OAuthGrants.configure<Env, "read" | "write">({
  service: "workerd-grants",
  scope: Schema.Literals(["read", "write"]),
  assertionWindowMs: 360_000,
}) {}

const keySets = HeraOidc.makeKeySets({
  lookup: (url) => Effect.tryPromise(async () => Schema.decodeUnknownSync(HeraOidc.KeySet)(await (await fetch(url)).json())),
  ttlMs: 600_000,
  againAfterMs: 1_000,
  maxEntries: 5,
})

/** `/call/<registry|grants>/<object>/<method>?times=n` with the input as JSON: n calls that overlap. */
async function call(request: Request, url: URL, env: Env): Promise<Response> {
  const [, , kind, name = "", method = ""] = url.pathname.split("/")
  const stub = (kind === "grants" ? env.GRANTS : env.REGISTRY).getByName(decodeURIComponent(name)) as unknown as Record<
    string,
    (input: unknown) => Promise<unknown>
  >
  const input = await request.json()
  const times = Number(url.searchParams.get("times") ?? 1)
  return Response.json(await Promise.all(Array.from({ length: times }, () => stub[method]!(input))))
}

const upstream = (path: string): Response => {
  if (path === "/boom") throw new Error("a secret")
  const status = Number(path.slice(1)) || 200
  return new Response(`data for ${path}`, {
    status,
    headers: { "content-type": "text/plain", "access-control-allow-origin": "*", "set-cookie": "s=1", vary: "Accept" },
  })
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith("/call/")) return call(request, url, env)
    if (url.pathname === "/typed") {
      const app = ClientRegistry.client<typeof Details, "read">(objects(env), env, "typed")
      const registered = app.register({ owner: "ada", details: { contact: "t", origins: ["https://t.example"], since: "2027-01-01T00:00:00.000Z" } })
      return Effect.runPromise(
        Effect.match(registered, {
          onSuccess: ({ details }) => Response.json({ isDate: details.since instanceof Date, since: details.since }),
          onFailure: (why) => Response.json(why.code),
        })
      )
    }
    if (url.pathname === "/jwt") {
      const check = keySets.check("https://issuer.test/jwks", await request.text(), {
        claims: Schema.Struct({}),
        algorithms: ["ES256"],
        issuer: "https://issuer.test",
        audience: "https://api.test",
        required: ["exp"],
        toleranceMs: 0,
      })
      return Effect.runPromise(Effect.match(check, { onSuccess: () => Response.json("ok"), onFailure: (why) => Response.json(String(why)) }))
    }
    const door = exactOriginCors({
      isRegistered: (origin) => ClientRegistry.originStanding(objects(env), env, origin),
      methods: ["GET"],
      requestHeaders: ["authorization"],
    })
    const serve = Effect.promise(() =>
      readThrough({ url: request.url, seconds: 60, ctx, hitHeader: "x-cache" }, async () => upstream(url.pathname)),
    )
    return Effect.runPromise(door.respond(request, serve))
  },
} satisfies ExportedHandler<Env>
