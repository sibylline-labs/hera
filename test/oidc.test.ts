import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { HeraOidc, type HeraOidcKeySet, type HeraOidcRules } from "../src/core/index"
import { makeSigningKey } from "./fixtures/jwt-keys"

const T0 = 1_700_000_000_000
const NOW = T0 / 1000
const Claims = Schema.Struct({ scope: Schema.String })
const RULES: HeraOidcRules<typeof Claims> = {
  claims: Claims,
  algorithms: ["ES256"],
  issuer: "https://issuer.example",
  audience: "https://api.example",
  required: ["exp"],
  toleranceMs: 30_000,
}
const good = { iss: RULES.issuer, aud: RULES.audience, exp: NOW + 60, scope: "read" }

/** Runs on a clock that stands at `T0` until it is moved. */
const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.provide(Effect.andThen(TestClock.setTime(T0), effect), TestClock.layer()))
const outcome = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (r) => (Result.isSuccess(r) ? "ok" : r.failure))

describe("HeraOidc.checkJwt", () => {
  // admits: boundary-io: a token comes from outside, and each rule that is not read on its own is a way in
  it("refuses a token for each rule it breaks, and says no more than whether the key was known", async () => {
    const key = await makeSigningKey("k1")
    const rsa = await makeSigningKey("k1", "RS256")
    const stranger = await makeSigningKey("k1")
    const check = async (token: string, rules: Partial<typeof RULES> = {}, keys: HeraOidcKeySet = { keys: [key.jwk] }) =>
      run(outcome(HeraOidc.checkJwt(token, keys, { ...RULES, ...rules })))

    const verified = await run(HeraOidc.checkJwt(await key.sign(good), { keys: [key.jwk] }, RULES))
    expect(verified).toEqual({ claims: { scope: "read" }, registered: { iss: good.iss, aud: good.aud, exp: good.exp } })

    for (const [name, token, rules, want] of [
      ["issuer", await key.sign({ ...good, iss: "https://other.example" }), {}, "refused"],
      ["audience", await key.sign({ ...good, aud: "https://other.example" }), {}, "refused"],
      ["expired", await key.sign({ ...good, exp: NOW - 31 }), {}, "refused"],
      ["inside the tolerance", await key.sign({ ...good, exp: NOW - 29 }), {}, "ok"],
      ["no expiry, and none asked for", await key.sign({ ...good, exp: undefined }), { required: [] }, "refused"],
      ["claims", await key.sign({ ...good, scope: 1 }), {}, "refused"],
      ["subject", await key.sign({ ...good, sub: "b" }), { subject: "a" }, "refused"],
      ["typ", await key.sign(good), { typ: "at+jwt" }, "refused"],
      ["algorithm not pinned", await rsa.sign(good), {}, "refused"],
      ["pinned away", await key.sign(good), { algorithms: ["RS256"] }, "refused"],
      ["unsigned", (await key.sign(good, { alg: "none" })).replace(/[^.]+$/, ""), {}, "refused"],
      ["another key of that name", await stranger.sign(good), {}, "refused"],
      ["a key not in the set", await key.sign(good, { kid: "k2" }), {}, "unknown_key"],
      ["too long", await key.sign({ ...good, pad: "x".repeat(16_384) }), {}, "refused"],
    ] as const) {
      expect([name, await check(token, rules as Partial<typeof RULES>)]).toEqual([name, want])
    }
    // A set that carries a private key is not one of public keys.
    expect(await check(await key.sign(good), {}, { keys: [{ ...key.jwk, d: "AA" }] })).toBe("refused")
  })

  // admits: boundary-io: the verifier under this skips a check whose value is unset, so an env value that is missing would accept any issuer
  it("dies on a rule that is empty or too wide, and never passes the token", async () => {
    const key = await makeSigningKey("k1")
    const token = await key.sign({ ...good, iss: "https://evil.example" })
    const wide = [{ toleranceMs: 300_001 }, { toleranceMs: Number.NaN }]
    for (const broken of [{ issuer: undefined }, { issuer: "" }, { audience: undefined }, { subject: "" }, { algorithms: [] }, ...wide]) {
      const rules = { ...RULES, ...broken } as unknown as typeof RULES
      const exit = await Effect.runPromiseExit(HeraOidc.checkJwt(token, { keys: [key.jwk] }, rules))
      expect(Exit.isFailure(exit) && Exit.hasDies(exit)).toBe(true)
    }
  })
})

describe("HeraOidc.makeKeySets", () => {
  // admits: algorithmic: the window and the swap are a sequence over one clock; a burst, a rotation and an outage each break a different step
  it("looks an unknown key up once per window, and keeps its keys through an outage", async () => {
    const [old, next] = [await makeSigningKey("old"), await makeSigningKey("next")]
    const [valid, rotated, forged] = [await old.sign(good), await next.sign(good), await old.sign(good, { kid: "made-up" })]
    let published: HeraOidcKeySet | "down" = { keys: [old.jwk] }
    let lookups = 0
    const sets = HeraOidc.makeKeySets({
      lookup: () =>
        Effect.suspend(() => {
          lookups += 1
          return published === "down" ? Effect.fail("down" as const) : Effect.as(Effect.yieldNow, published)
        }),
      ttlMs: 600_000,
      againAfterMs: 30_000,
      maxEntries: 5,
    })
    const check = (token: string) => outcome(sets.check("issuer", token, RULES))
    const burst = (token: string) => Effect.forEach(Array.from({ length: 20 }, () => token), check, { concurrency: "unbounded" })

    await run(
      Effect.gen(function* () {
        expect(yield* check(valid)).toBe("ok")
        yield* burst(forged)
        expect(lookups).toBe(1)

        published = { keys: [old.jwk, next.jwk] }
        yield* TestClock.adjust(29_999)
        expect(yield* check(rotated)).toBe("unknown_key")
        expect(lookups).toBe(1)
        yield* TestClock.adjust(1)
        expect(yield* check(rotated)).toBe("ok")
        expect(lookups).toBe(2)

        published = "down"
        yield* TestClock.adjust(30_000)
        const answers = yield* burst(forged)
        expect(lookups).toBe(3)
        expect(answers.filter((answer) => answer === "down")).toHaveLength(1)
        expect(yield* check(valid)).toBe("ok")
        expect(yield* check(rotated)).toBe("ok")
        expect(lookups).toBe(3)
      })
    )
  })
})
