import { createHash } from "node:crypto"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { makeSigningKey, type TestSigningKey } from "../fixtures/jwt-keys"
import { bundleWorkerFixtures } from "./bundle"

/**
 * `/edge`, `/oauth` and `HeraOidc` on workerd: its shared cache, its objects over their own SQLite and
 * alarms, overlapping RPC calls, and its WebCrypto.
 */
const outDir = join(import.meta.dirname, "..", "..", "data", "scratch", "workerd-governed-clients")
const [A, B, C] = ["https://a.example", "https://b.example", "https://c.example"]
const SINCE = "2027-01-01T00:00:00.000Z"

let mf: Miniflare | undefined
let published: ReadonlyArray<object> = []
let lookups = 0

beforeAll(async () => {
  bundleWorkerFixtures(["governed-clients-worker.ts"], outDir)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "governed-clients-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { REGISTRY: { className: "Registry", useSQLite: true }, GRANTS: { className: "Grants", useSQLite: true } },
    // Local workerd has no jurisdictions, and says so unless it is told that this is local.
    bindings: { OTP_KEY: "k".repeat(32), HERA_LOCAL_WORKERD: "1" },
    outboundService: () => {
      lookups += 1
      return Response.json({ keys: published }) as never
    },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

type Answer = { readonly ok: boolean; readonly code?: string; readonly value?: any }
async function calls(at: string, method: string, input: object = {}, times = 1): Promise<ReadonlyArray<Answer>> {
  const [kind, name] = at.split("/") as [string, string]
  const response = await mf!.dispatchFetch(`http://api.test/call/${kind}/${encodeURIComponent(name)}/${method}?times=${times}`, {
    method: "POST",
    body: JSON.stringify(input),
  })
  return (await response.json()) as ReadonlyArray<Answer>
}
async function ask(at: string, method: string, input: object = {}): Promise<any> {
  const [answer] = await calls(at, method, input)
  if (answer?.ok !== true) throw new Error(`${method}: ${answer?.code}`)
  return answer.value
}
async function until(read: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 5_000; !(await read()); ) {
    if (Date.now() > deadline) throw new Error("it never came to that")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
const read = async (path: string, origin: string, method = "GET") => {
  const headers = { origin, ...(method === "OPTIONS" ? { "access-control-request-method": "GET" } : {}) }
  const reply = await mf!.dispatchFetch(`http://api.test${path}`, { method, headers })
  const body = await reply.text()
  return { status: reply.status, allowed: reply.headers.get("access-control-allow-origin"), cache: reply.headers.get("x-cache"), cookie: reply.headers.get("set-cookie"), vary: reply.headers.get("vary"), body }
}
const allowed = async (origin: string) => (await read("/404", origin)).allowed
async function activate(id: string, origin: string): Promise<void> {
  const at = `registry/client:${id}`
  await ask(at, "register", { owner: "ada", details: { contact: "ops@a.example", origins: [origin], since: SINCE } })
  const { code } = await ask(at, "issueCode", { owner: "ada" })
  const spent = await calls(at, "redeemCode", { owner: "ada", code }, 2)
  expect(spent.map((answer) => answer.code ?? "active").toSorted()).toEqual(["active", "contact_refused"])
  await until(async () => (await allowed(origin)) === origin)
}
const hash = (value: string): string => createHash("sha256").update(value).digest("hex")

describe("governed clients on workerd", () => {
  // admits: boundary-io: only workerd has the shared cache, which answers every origin with one stored reply whatever its `Vary` says
  test("a warm edge cache names each caller's own origin, and nobody else's, on every exit", async () => {
    await activate("a", A)
    await activate("b", B)
    expect(await read("/200", A)).toMatchObject({ status: 200, allowed: A, cache: "miss", cookie: null })
    await until(async () => (await read("/200", A)).cache === "hit")
    for (const [origin, want] of [[A, A], [B, B], [C, null], [A, A]] as const) {
      expect(await read("/200", origin)).toEqual({ status: 200, allowed: want, cache: "hit", cookie: null, vary: "Origin", body: "data for /200" })
      for (const status of [404, 500]) expect(await read(`/${status}`, origin)).toMatchObject({ status, allowed: want, cache: null })
      const broken = await read("/boom", origin)
      expect([broken.status, broken.allowed, broken.body.includes("a secret")]).toEqual([503, want, false])
      expect(await read("/200", origin, "OPTIONS")).toMatchObject({ status: 204, allowed: want })
    }
  }, 20_000)

  // admits: integration: suspension is felt through the gateway before any list is told, and a retired id is held by the object itself
  test("a suspended app's origin is shut at once, and a retired app's id and grants are gone for good", async () => {
    const D = "https://d.example"
    await activate("d", D)
    await ask("registry/client:d", "suspend")
    expect(await allowed(D)).toBeNull()
    await ask("registry/client:d", "reinstate")
    // The suspension's job may have unlisted the origin by now. A job lists it again.
    await until(async () => (await allowed(D)) === D)

    await ask("registry/client:d", "addHolder", { holder: "bob" })
    const consent = { clientId: "d", redirectUri: `${D}/cb`, challenge: "x".repeat(43), scopes: ["read"] }
    await ask("grants/user:bob", "storeCode", { ...consent, code: hash("d1") })
    await ask("registry/client:d", "retire", { owner: "ada", evenUnknown: false })
    expect(await allowed(D)).toBeNull()
    const [again] = await calls("registry/client:d", "register", { owner: "eve", details: { contact: "e", origins: [D], since: SINCE } })
    expect(again).toMatchObject({ ok: false, code: "client_id_taken" })
    let n = 0
    await until(async () => (await calls("grants/user:bob", "storeCode", { ...consent, code: hash(`late${(n += 1)}`) }))[0]?.code === "consent_refused")
  }, 20_000)

  // admits: boundary-io: details go in encoded and come back decoded over a real RPC, which is where the two forms part
  test("a typed client sends an app's details as its schema encodes them, and reads them back decoded", async () => {
    const reply = await mf!.dispatchFetch("http://api.test/typed")
    expect(await reply.json()).toEqual({ isDate: true, since: SINCE })
  }, 20_000)

  // admits: boundary-io: calls that overlap in one real object must leave one winner; a day's cap is the same claim ten times over
  test("one of two uses wins: a code, a refresh token, an assertion, and the last call of a day", async () => {
    const at = "grants/user:carol"
    const verifier = "a-verifier-long-enough-for-rfc-7636-0123456789"
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const consent = { clientId: "a", redirectUri: `${A}/cb`, challenge, scopes: ["read"] }
    const redeem = { clientId: "a", redirectUri: `${A}/cb`, verifier }
    const outcomes = (answers: ReadonlyArray<Answer>) => answers.map((answer) => answer.value?.outcome ?? answer.code).toSorted()

    for (const code of ["one", "two", "three"]) await ask(at, "storeCode", { ...consent, code: hash(code) })
    expect(outcomes(await calls(at, "redeem", { ...redeem, code: hash("one"), verifier: `${verifier}x`, next: hash("r") }))).toEqual(["refused"])
    expect(outcomes(await calls(at, "redeem", { ...redeem, code: hash("one"), next: hash("r1") }, 2))).toEqual(["granted", "reused"])
    expect(await ask(at, "listGrants")).toEqual([])

    await ask(at, "redeem", { ...redeem, code: hash("two"), next: hash("s1") })
    expect(outcomes(await calls(at, "rotate", { clientId: "a", presented: hash("s1"), next: hash("s2") }, 2))).toEqual(["granted", "reused"])
    expect((await ask(at, "rotate", { clientId: "a", presented: hash("s2"), next: hash("s3") })).outcome).toBe("refused")

    const { grantId } = await ask(at, "redeem", { ...redeem, code: hash("three"), next: hash("t1") })
    expect((await ask(at, "rotate", { clientId: "a", presented: hash("t1"), next: hash("t2") })).outcome).toBe("granted")
    // Another app that holds the used code and the used token can end nothing with them.
    expect((await ask(at, "redeem", { ...redeem, clientId: "b", code: hash("three"), next: hash("x") })).outcome).toBe("refused")
    expect((await ask(at, "rotate", { clientId: "b", presented: hash("t1"), next: hash("x") })).outcome).toBe("refused")
    expect((await ask(at, "listGrants")).map((grant: { grantId: string }) => grant.grantId)).toEqual([grantId])
    expect(await ask(at, "revokeGrant", { grantId })).toEqual({ revoked: true })
    expect((await ask(at, "rotate", { clientId: "a", presented: hash("t2"), next: hash("t3") })).outcome).toBe("refused")
    expect(await ask(at, "listGrants")).toEqual([])

    const seen = await calls("grants/client:a", "spendAssertion", { jti: hash("j"), expiresAt: Date.now() + 60_000 }, 2)
    expect(seen.map((answer) => answer.value.first).toSorted()).toEqual([false, true])

    const spent = await calls("registry/client:b", "spend", { kind: "read" }, 12)
    expect(spent.filter((answer) => answer.ok)).toHaveLength(10)
    expect(spent.filter((answer) => answer.code === "rate_limited")).toHaveLength(2)
  }, 20_000)

  // admits: boundary-io: workerd's own WebCrypto and fetch; an unknown kid must cost one lookup in its window and no more
  test("a token is checked against the issuer's published keys, looked up again for a new one", async () => {
    const [old, next] = [await makeSigningKey("old"), await makeSigningKey("next")]
    published = [old.jwk]
    const claims = { iss: "https://issuer.test", aud: "https://api.test", exp: Math.floor(Date.now() / 1000) + 600 }
    const check = async (key: TestSigningKey, over: object = {}, header: object = {}) => {
      const reply = await mf!.dispatchFetch("http://api.test/jwt", { method: "POST", body: await key.sign({ ...claims, ...over }, header) })
      return reply.json()
    }
    expect(await check(old)).toBe("ok")
    for (const [over, header] of [[{ iss: "https://evil.test" }, {}], [{ aud: "https://evil.test" }, {}], [{}, { alg: "RS256" }], [{}, { alg: "none" }]]) {
      expect(await check(old, over, header)).toBe("refused")
    }
    published = [old.jwk, next.jwk]
    expect(await Promise.all([check(next), check(next), check(next)])).toEqual(["unknown_key", "unknown_key", "unknown_key"])
    expect(lookups).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(await check(next)).toBe("ok")
    expect(lookups).toBe(2)
  }, 20_000)
})
