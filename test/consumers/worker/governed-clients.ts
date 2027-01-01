// The edge and OAuth subpaths as a consumer Worker sees them: every `@ts-expect-error` below is a
// choice that widens access and must be made, or an origin nobody looked up.
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { exactOriginCors, withCors } from "@sibylline-labs/hera/edge"
import { ClientRegistry, type HeraClientObjects, type HeraPinnedNamespace, OAuthGrants } from "@sibylline-labs/hera/oauth"

const Scope = Schema.Literals(["read", "write"])

export class Grants extends OAuthGrants.configure<object, typeof Scope.Type>({
  service: "grants",
  scope: Scope,
  assertionWindowMs: 360_000,
}) {}

declare const namespace: DurableObjectNamespace<Grants>
const objects: HeraPinnedNamespace = { namespace, jurisdiction: "eu" }
export const listed: Effect.Effect<ReadonlyArray<"read" | "write">, unknown> = Effect.map(
  OAuthGrants.user<typeof Scope.Type>(objects, "u1").listGrants({}),
  (grants) => grants.flatMap((grant) => grant.scopes)
)

// @ts-expect-error the jurisdiction has no default
export const unpinned: HeraPinnedNamespace = { namespace }

// @ts-expect-error the scopes have no default
export const unscoped = OAuthGrants.configure<object, "read">({ service: "grants", assertionWindowMs: 1 })

// @ts-expect-error a user's object does not answer what a client's does
export const wrongKind = OAuthGrants.user(objects, "u1").spendAssertion

// @ts-expect-error a request's own header is not a registered origin
export const reflected = withCors(new Response(), "https://evil.example")

// @ts-expect-error a reply that can still fail would leave undressed
export const undressed = exactOriginCors({ isRegistered: () => Effect.succeed(true), methods: [], requestHeaders: [] }).respond(new Request("https://x.test"), Effect.fail("no"))

const Details = Schema.Struct({ since: Schema.DateFromString })
declare const both: HeraClientObjects
const app = ClientRegistry.client<typeof Details, "read">(both, {}, "a1")
export const since: Effect.Effect<Date, unknown> = Effect.map(
  app.register({ owner: "ada", details: { since: "2027-01-01T00:00:00.000Z" } }),
  (registered) => registered.details.since
)

// @ts-expect-error details are sent as their schema encodes them, not as it decodes them
export const decodedIn = app.update({ owner: "ada", details: { since: new Date() } })

// @ts-expect-error the details' own type does not say how they are sent
export const typeAlone = ClientRegistry.client<typeof Details.Type, "read">(both, {}, "a1")

const Branded = Schema.String.pipe(Schema.brand("Scope"))
// @ts-expect-error a scope reads the same in and out, so that `storeCode` takes what `listGrants` answers
export const branded = OAuthGrants.configure<object, typeof Branded.Type>({ service: "grants", scope: Branded, assertionWindowMs: 1 })
