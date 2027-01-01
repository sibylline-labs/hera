/**
 * Checks a signed JWT against a key set: the verifying door to `effect/jose`, beside the two that sign.
 * `effect/jose` is unstable, so none of its types may appear in an exported signature here.
 *
 * Invariants:
 *  - The caller names the algorithms, issuer, audience and claims it needs. An empty one is a defect
 *    and never a pass: the verifier under this skips a check whose value is missing.
 *  - A token with no `exp` is refused whatever the caller names, since it would be good for ever.
 *  - A refusal says only whether the key was unknown. A token's own words go nowhere.
 *  - A token is measured before it is parsed.
 */
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Signature from "effect/crypto/Signature"
import * as Effect from "effect/Effect"
import * as Jwks from "effect/jose/Jwks"
import * as Jwt from "effect/jose/Jwt"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { fn } from "../fn/index.js"
import type { HeraOidcKeySet, HeraOidcRefusal, HeraOidcRules, HeraOidcVerified } from "./oidc-types.js"

const MAX_TOKEN_LENGTH = 16_384
const MAX_KEYS = 64
const MAX_TOLERANCE_MS = 5 * 60_000

const signatures = Layer.provide(Signature.layerWebCrypto, SecureRandom.layerWebCrypto)

/** A key set from outside: bounded, and refused whole when it carries a private or symmetric key. */
export const KeySet: Schema.Codec<HeraOidcKeySet> = Schema.Struct({
  keys: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)).check(Schema.isMaxLength(MAX_KEYS)),
}).check(Schema.makeFilter((set) => Schema.is(Jwks.KeySet)(set) || "not a set of public keys"))

function assertRules(rules: HeraOidcRules<Schema.ConstraintDecoder<unknown>>): void {
  const named = [rules.issuer, rules.audience, ...(rules.subject === undefined ? [] : [rules.subject])]
  if (rules.algorithms.length === 0 || named.some((value) => typeof value !== "string" || value === "")) {
    throw new RangeError("HeraOidc: algorithms, issuer, audience and a given subject must not be empty")
  }
  if (!(rules.toleranceMs >= 0 && rules.toleranceMs <= MAX_TOLERANCE_MS)) {
    throw new RangeError("HeraOidc: toleranceMs must be from zero to five minutes")
  }
}

const verifyWith = fn("HeraOidc.verify")(function* <S extends Schema.ConstraintDecoder<unknown>>(
  token: string,
  keys: Jwks.Jwks["Service"],
  rules: HeraOidcRules<S>
) {
  yield* Effect.sync(() => assertRules(rules))
  if (token.length > MAX_TOKEN_LENGTH) return yield* Effect.fail<HeraOidcRefusal>("refused")
  const verified = yield* Jwt.verifyWithKeySet(rules.claims, token, {
    algorithms: rules.algorithms,
    issuer: rules.issuer,
    audience: rules.audience,
    subject: rules.subject,
    typ: rules.typ,
    clockTolerance: rules.toleranceMs,
    requiredClaims: ["exp", ...rules.required],
  }).pipe(
    Effect.catchReason("JoseError", "KeyNotFound", () => Effect.fail("unknown_key" as const)),
    Effect.mapError((error): HeraOidcRefusal => (error === "unknown_key" ? error : "refused")),
    Effect.provide(Layer.merge(Layer.succeed(Jwks.Jwks, keys), signatures))
  )
  return { claims: verified.claims, registered: verified.registeredClaims } satisfies HeraOidcVerified<S["Type"]>
})

/** The keys of one set, each imported when it is first used. */
export interface HeldKeys {
  readonly verify: <S extends Schema.ConstraintDecoder<unknown>>(
    token: string,
    rules: HeraOidcRules<S>
  ) => Effect.Effect<HeraOidcVerified<S["Type"]>, HeraOidcRefusal>
}

/** Fails with `refused` for a set that is not one of public keys. */
export const holdKeys = (keys: HeraOidcKeySet): Effect.Effect<HeldKeys, "refused"> =>
  Schema.decodeUnknownEffect(KeySet)(keys).pipe(
    Effect.andThen(Schema.decodeUnknownEffect(Jwks.KeySet)(keys)),
    Effect.mapError(() => "refused" as const),
    Effect.flatMap(Jwks.makeLocal),
    Effect.map((service): HeldKeys => ({
      // `ConstraintDecoder` decodes with no service, which a generic `S` cannot show the compiler.
      verify: (token, rules) =>
        verifyWith(token, service, rules) as Effect.Effect<HeraOidcVerified<(typeof rules)["claims"]["Type"]>, HeraOidcRefusal>,
    }))
  )

/**
 * Checks `token` against a key set the caller already holds, such as the keys an app registered. Fails
 * with `unknown_key` when the set has no key for it, and with `refused` for everything else.
 */
export const checkJwt = <S extends Schema.ConstraintDecoder<unknown>>(
  token: string,
  keys: HeraOidcKeySet,
  rules: HeraOidcRules<S>
): Effect.Effect<HeraOidcVerified<S["Type"]>, HeraOidcRefusal> =>
  Effect.flatMap(holdKeys(keys), (held) => held.verify(token, rules))
