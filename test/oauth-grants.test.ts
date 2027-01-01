import { createHash } from "node:crypto"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { OAuthGrants } from "../src/server/oauth/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
const DAY = 86_400_000
const Scope = Schema.Literals(["read", "write"])
type Scope = typeof Scope.Type

const hash = (value: string): string => createHash("sha256").update(value).digest("hex")
const s256 = (value: string): string => createHash("sha256").update(value).digest("base64url")
const VERIFIER = "a-verifier-long-enough-for-rfc-7636-0123456789"
const BACK = "https://app.example/cb"

class Grants extends OAuthGrants.configure<object, Scope>({ service: "grants", scope: Scope, assertionWindowMs: 360_000 }) {}

function open(idName = "user:ada") {
  const harness = makeTestDurableObjectState({ idName, initialTimeMs: T0 })
  const grants = new Grants(harness.state, {})
  const store = (code: string, clientId = "app", challenge = s256(VERIFIER)) =>
    grants.storeCode({ code: hash(code), clientId, redirectUri: BACK, challenge, scopes: ["read"] })
  const redeem = (code: string, next: string, over: object = {}) =>
    grants.redeem({ code: hash(code), clientId: "app", redirectUri: BACK, verifier: VERIFIER, next: hash(next), ...over })
  const rotate = (presented: string, next: string, clientId = "app") =>
    grants.rotate({ presented: hash(presented), clientId, next: hash(next) })
  const count = (table: string) => Number((harness.sqliteDb.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n)
  return { harness, grants, store, redeem, rotate, count }
}
const value = <A>(result: { readonly ok: true; readonly value: A } | { readonly ok: false; readonly code: string }): A => {
  if (!result.ok) throw new Error(`refused: ${result.code}`)
  return result.value
}
const outcome = async (result: Promise<{ readonly ok: true; readonly value: { readonly outcome: string } } | { readonly ok: false; readonly code: string }>) =>
  value(await result).outcome

describe("OAuthGrants", () => {
  // admits: algorithmic: each check of a redemption is its own branch, and one that spent the code would lock an honest app out
  it("refuses a code for each thing that is wrong, and spends nothing by it", async () => {
    const { store, redeem } = open()
    value(await store("c"))
    for (const over of [
      { verifier: `${VERIFIER}x` },
      { verifier: s256(VERIFIER) },
      { verifier: "short" },
      { clientId: "other" },
      { redirectUri: `${BACK}/x` },
    ]) expect([over, await outcome(redeem("c", "r", over))]).toEqual([over, "refused"])
    expect(await outcome(redeem("unknown", "r"))).toBe("refused")
    expect(value(await redeem("c", "r", { redirectUri: null }))).toEqual({ outcome: "granted", grantId: expect.any(String), scopes: ["read"] })
    // `plain` sends the verifier itself as the challenge, which is not 43 characters here.
    expect(await store("p", "app", VERIFIER)).toMatchObject({ ok: false, status: 400 })
  })

  // admits: algorithmic: a copy is only seen by its second use, and what ends is another row's
  it("ends the whole grant on a second use, and no other grant", async () => {
    const { store, redeem, rotate, count, grants } = open()
    for (const code of ["a", "b", "c"]) value(await store(code))
    expect(await outcome(redeem("a", "a1"))).toBe("granted")
    expect(await outcome(redeem("b", "b1"))).toBe("granted")
    expect(await outcome(redeem("c", "c1"))).toBe("granted")

    expect(await outcome(rotate("a1", "a2"))).toBe("granted")
    expect(await outcome(rotate("a2", "a3"))).toBe("granted")
    expect(await outcome(rotate("a1", "x"))).toBe("reused")
    expect(await outcome(rotate("a3", "x"))).toBe("refused")

    expect(await outcome(redeem("b", "x"))).toBe("reused")
    expect(await outcome(rotate("b1", "x"))).toBe("refused")

    expect(value(await grants.listGrants({}))).toHaveLength(1)
    expect(await outcome(rotate("c1", "c2", "other"))).toBe("refused")
    expect(await outcome(rotate("c1", "c2"))).toBe("granted")
    expect(count("refresh_tokens")).toBe(2)
  })

  // admits: algorithmic: the order of two checks decides whether someone who only holds a used secret can end another app's grant
  it("ends no grant for a used code or token that comes without what it is tied to", async () => {
    const { store, redeem, rotate, grants } = open()
    value(await store("a"))
    expect(await outcome(redeem("a", "a1"))).toBe("granted")
    expect(await outcome(rotate("a1", "a2"))).toBe("granted")
    for (const over of [{ clientId: "other" }, { redirectUri: `${BACK}/x` }, { verifier: `${VERIFIER}x` }, { verifier: "short" }]) {
      expect([over, await outcome(redeem("a", "x", over))]).toEqual([over, "refused"])
    }
    expect(await outcome(rotate("a1", "x", "other"))).toBe("refused")
    expect(value(await grants.listGrants({}))).toHaveLength(1)
    expect(await outcome(rotate("a2", "a3"))).toBe("granted")
    expect(await outcome(redeem("a", "x", { redirectUri: null }))).toBe("reused")
    expect(await outcome(rotate("a3", "x"))).toBe("refused")
  })

  // admits: integration: a revocation, an unused code and the next refresh are three rows of two tables, decided together
  it("lists what is live, and a revoked grant takes its tokens and its client's unused codes with it", async () => {
    const { store, redeem, rotate, grants } = open()
    for (const [code, client] of [["a", "app"], ["late", "app"], ["b", "other"]] as const) value(await store(code, client))
    const granted = value(await redeem("a", "a1"))
    value(await redeem("b", "b1", { clientId: "other" }))
    const grantId = granted.outcome === "granted" ? granted.grantId : ""
    expect(value(await grants.listGrants({}))).toContainEqual({ grantId, clientId: "app", scopes: ["read"], createdAt: new Date(T0).toISOString() })

    expect(value(await grants.revokeGrant({ grantId }))).toEqual({ revoked: true })
    expect(value(await grants.revokeGrant({ grantId }))).toEqual({ revoked: false })
    expect(await outcome(rotate("a1", "a2"))).toBe("refused")
    expect(await outcome(redeem("late", "x"))).toBe("refused")
    expect(value(await grants.listGrants({})).map((grant) => grant.clientId)).toEqual(["other"])
    expect(value(await grants.revokeClient({ clientId: "other" }))).toEqual({ revoked: 1 })
    expect(value(await grants.listGrants({}))).toEqual([])
    // The person may change their mind.
    expect(value(await store("again", "other"))).toEqual({ stored: true })
  })

  // admits: integration: a retirement and a consent race across two objects, and either can arrive first
  it("takes no consent for a retired client, even one retired before this person ever agreed", async () => {
    const { store, redeem, grants } = open()
    expect(value(await grants.retireClient({ clientId: "app" }))).toEqual({ revoked: 0 })
    expect(await store("a")).toMatchObject({ ok: false, code: "consent_refused" })
    value(await store("b", "other"))
    value(await redeem("b", "b1", { clientId: "other" }))
    value(await grants.close({}))
    expect(value(await grants.listGrants({}))).toEqual([])
    expect(await store("c", "third")).toMatchObject({ ok: false, code: "consent_refused" })
  })

  // admits: algorithmic: the lifetimes are clock arithmetic in the object, and the sweep must leave nothing behind
  it("lets codes and tokens run out, and sweeps them", async () => {
    const { harness, store, redeem, rotate, grants, count } = open()
    value(await store("late"))
    harness.advanceClock(60_000)
    expect(await outcome(redeem("late", "x"))).toBe("refused")
    value(await store("a"))
    expect(await outcome(redeem("a", "a1"))).toBe("granted")
    harness.advanceClock(30 * DAY)
    expect(value(await grants.listGrants({}))).toEqual([])
    expect(await outcome(rotate("a1", "a2"))).toBe("refused")
    await grants.alarm()
    for (const table of ["codes", "refresh_tokens", "grants"]) expect([table, count(table)]).toEqual([table, 0])
  })

  // admits: algorithmic: a grant outlives each of its tokens, so a sweep that goes by a token's own age forgets the copies
  it("sees an old refresh token used again for as long as its grant lives, and then sweeps the lot", async () => {
    const { harness, store, redeem, rotate, grants, count } = open()
    for (const code of ["a", "b"]) {
      value(await store(code))
      expect(await outcome(redeem(code, `${code}1`))).toBe("granted")
    }
    harness.advanceClock(20 * DAY)
    for (const code of ["a", "b"]) expect(await outcome(rotate(`${code}1`, `${code}2`))).toBe("granted")
    harness.advanceClock(20 * DAY)
    await grants.alarm()
    expect(count("refresh_tokens")).toBe(4)
    expect(await outcome(rotate("a1", "x"))).toBe("reused")
    expect(await outcome(rotate("a2", "x"))).toBe("refused")
    harness.advanceClock(10 * DAY)
    await grants.alarm()
    for (const table of ["refresh_tokens", "grants"]) expect([table, count(table)]).toEqual([table, 0])
  })

  // admits: algorithmic: an assertion that outlives the window could be used again once its jti was forgotten
  it("remembers an assertion for as long as it could pass, and refuses one it could not remember", async () => {
    const { harness, grants, count } = open("client:app")
    const spend = async (jti: string, expiresAt: number) => value(await grants.spendAssertion({ jti: hash(jti), expiresAt })).first
    expect(await spend("long", T0 + 360_001)).toBe(false)
    expect(await spend("past", T0)).toBe(false)
    expect(count("sqlite_master")).toBe(0)
    expect(await spend("j", T0 + 360_000)).toBe(true)
    harness.advanceClock(359_999)
    expect(await spend("j", T0 + 360_000)).toBe(false)
    expect(await spend("k", T0 + 400_000)).toBe(true)
    harness.advanceClock(DAY)
    await grants.alarm()
    expect(count("assertions")).toBe(0)
  })

  // admits: integration: one class serves two kinds of object, and a method asked of the wrong one would keep its rows where nobody looks
  it("answers only for the kind it is named for, and stores nothing when asked", async () => {
    const user = open()
    expect(await user.grants.spendAssertion({ jti: hash("j"), expiresAt: T0 + 1 })).toMatchObject({ ok: false, code: "wrong_object" })
    expect(await open("client:app").grants.listGrants({})).toMatchObject({ ok: false, code: "wrong_object" })
    expect(value(await user.grants.listGrants({}))).toEqual([])
    expect(await outcome(user.redeem("c", "r"))).toBe("refused")
    expect(user.grants.isInitialized()).toBe(false)
    expect(() => open("device:ada")).toThrow()
  })

  // admits: boundary-io: a jurisdiction read from an env value that is unset would name every object outside all of them, for good
  it("names no object without a jurisdiction", () => {
    const named: string[] = []
    const namespace = { jurisdiction: () => namespace, getByName: (name: string) => named.push(name) } as unknown as DurableObjectNamespace<any>
    for (const jurisdiction of [undefined, ""]) {
      expect(() => OAuthGrants.user({ namespace, jurisdiction: jurisdiction as never }, "ada")).toThrow(RangeError)
    }
    expect(named).toEqual([])
  })
})
