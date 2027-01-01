import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { AppOrigin } from "../src/server/edge/index"
import { ClientRegistry, type HeraClientNotice, type HeraClientObjects, OAuthGrants } from "../src/server/oauth/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

/** 2023-11-14T22:13:20Z: 6400 s before midnight. */
const T0 = 1_700_000_000_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const ORIGIN = AppOrigin.make("https://app.example")

const Details = Schema.Struct({ name: Schema.String, contact: Schema.String, origins: Schema.Array(AppOrigin), mode: Schema.Literals(["spa", "bff"]), size: Schema.optionalKey(Schema.Number) })
type Details = typeof Details.Type
const details: Details = { name: "Trains", contact: "ops@app.example", origins: [ORIGIN], mode: "spa" }

interface World {
  readonly otpKey: string
  readonly objects: HeraClientObjects
  readonly mail: HeraClientNotice<Details>[]
  mailDown: boolean
}
class Registry extends ClientRegistry.configure<World, typeof Details, "read" | "checkout">({
  service: "registry",
  details: Details,
  contactOf: ({ contact }) => contact,
  originsOf: ({ origins }) => origins,
  mayReplace: (before, after) => before.mode === after.mode,
  quotas: { read: 1000, checkout: 10 },
  objects: (env) => env.objects,
  otpKey: (env) => Redacted.make(env.otpKey),
  sendNotice: (notice, env) => Effect.suspend(() => (env.mailDown ? Effect.fail("down") : Effect.sync(() => void env.mail.push(notice)))),
}) {}
class Grants extends OAuthGrants.configure<World, string>({ service: "grants", scope: Schema.String, assertionWindowMs: MINUTE }) {}

type ByName = { readonly getByName: (name: string) => unknown }
type Call = { readonly object: string; readonly method: string; readonly when: "before" | "after" }

/** Real objects over real SQLite, found by name through a stand-in for the two namespaces. */
function open(otpKey = "k".repeat(32)) {
  const clock = { now: T0 }
  const held = new Map<string, { readonly object: any; readonly harness: ReturnType<typeof makeTestDurableObjectState> }>()
  let fault: (call: Call) => void = () => undefined
  const namespace = (prefix: string, Class: new (ctx: DurableObjectState, env: World, overrides?: any) => object) => {
    const self = {
      jurisdiction: () => self,
      getByName: (name: string) => {
        const at = `${prefix}${name}`
        if (!held.has(at)) {
          const harness = makeTestDurableObjectState({ idName: name, initialTimeMs: T0 })
          held.set(at, { harness, object: new Class(harness.state, env, { now: () => clock.now }) })
        }
        const { object } = held.get(at)!
        return new Proxy(object, {
          // `then` is no method: a stub that answered it would be awaited as a promise.
          get: (_, method: string) =>
            typeof object[method] !== "function"
              ? undefined
              : async (...args: unknown[]) => {
                  fault({ object: at, method, when: "before" })
                  const answer = await object[method](...args)
                  fault({ object: at, method, when: "after" })
                  return answer
                },
        })
      },
    }
    return self as unknown as DurableObjectNamespace<any>
  }
  const env: World = {
    otpKey,
    mail: [],
    mailDown: false,
    objects: { jurisdiction: "eu", get registry() { return registry }, get grants() { return grants } },
  }
  const registry: DurableObjectNamespace<any> = namespace("", Registry as never)
  const grants = namespace("grants/", Grants as never)
  const app = (id = "a1") => (registry as unknown as ByName).getByName(`client:${id}`) as Registry
  /** Runs every alarm that is due, and what they cause, until nothing is. */
  const settle = async (ms = 0) => {
    clock.now += ms
    for (let round = 0; round < 5; round += 1) for (const { object } of [...held.values()]) await object.alarm()
  }
  const rows = (at: string, table: string): ReadonlyArray<unknown> => {
    const db = held.get(at)?.harness.sqliteDb
    const found = db?.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table)
    return found === undefined ? [] : db!.prepare(`SELECT * FROM ${table}`).all()
  }
  const run = (at: string, sql: string) => void held.get(at)!.harness.sqliteDb.exec(sql)
  const standing = (origin: string) => Effect.runPromise(ClientRegistry.originStanding(env.objects, env, origin))
  return { env, clock, app, grants, settle, rows, run, standing, onCall: (f: typeof fault = () => undefined) => void (fault = f) }
}
type Opened = ReturnType<typeof open>

const value = <A>(result: { readonly ok: true; readonly value: A } | { readonly ok: false; readonly code: string }): A => {
  if (!result.ok) throw new Error(`refused: ${result.code}`)
  return result.value
}
async function active(world: Opened, id = "a1", owner = "ada") {
  const app = world.app(id)
  value(await app.register({ owner, details }))
  const { code } = value(await app.issueCode({ owner }))
  value(await app.redeemCode({ owner, code }))
  await world.settle()
  return app
}
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0")

describe("ClientRegistry: the contact code", () => {
  // admits: algorithmic: five guesses, five minutes and ten codes an hour are three counters, and each must hold when another is reset
  it("works once, for five guesses and five minutes, and a new one earns only so many more", async () => {
    const world = open()
    const app = world.app()
    value(await app.register({ owner: "ada", details }))
    const issue = async () => value(await app.issueCode({ owner: "ada" }))
    const guess = async (code: string, owner = "ada") => {
      const answer = await app.redeemCode({ owner, code })
      return answer.ok ? answer.value.status : answer.code
    }
    const first = await issue()
    expect(first.to).toBe(details.contact)
    expect(JSON.stringify(world.rows("client:a1", "contact_code"))).not.toContain(first.code)
    expect(await guess(first.code, "bob")).toBe("app_not_found")
    for (let n = 0; n < 5; n += 1) expect(await guess(wrong(first.code))).toBe("contact_refused")
    expect(await guess(first.code)).toBe("contact_refused")

    const late = await issue()
    world.clock.now += 5 * MINUTE
    expect(await guess(late.code)).toBe("contact_refused")

    for (let n = 2; n < 10; n += 1) await issue()
    expect(await app.issueCode({ owner: "ada" })).toMatchObject({ ok: false, status: 429, retryAfter: 55 * 60 })
    world.clock.now += HOUR
    const unsent = await issue()
    value(await app.withdrawCode({ id: unsent.id }))
    expect(await guess(unsent.code)).toBe("contact_refused")
    const last = await issue()
    expect(await guess(last.code)).toBe("active")
    expect(await guess(last.code)).toBe("contact_refused")
    expect(await app.issueCode({ owner: "ada" })).toMatchObject({ ok: false, code: "contact_confirmed" })
  })

  // admits: integration: a moved address must end the proof of the old one, and a code already sent to it
  it("belongs to the address it was sent to, and needs a key that can keep it", async () => {
    const world = open()
    const app = await active(world)
    const moved = { ...details, contact: "new@app.example" }
    expect(await app.update({ owner: "ada", details: { ...details, mode: "bff" } })).toMatchObject({ ok: false, code: "details_fixed" })
    expect(value(await app.update({ owner: "ada", details: { ...details, name: "T" } })).status).toBe("active")
    expect(value(await app.update({ owner: "ada", details: moved })).status).toBe("pending_contact")
    const old = value(await app.issueCode({ owner: "ada" }))
    value(await app.update({ owner: "ada", details }))
    expect(await app.redeemCode({ owner: "ada", code: old.code })).toMatchObject({ ok: false, code: "contact_refused" })

    const weak = open("short").app()
    value(await weak.register({ owner: "ada", details }))
    expect(await weak.issueCode({ owner: "ada" })).toMatchObject({ ok: false, status: 503 })
  })
})

describe("ClientRegistry: standing", () => {
  // admits: integration: an app and its origins are separate objects, and the origin's list lags behind the app
  it("lets an origin in only while an active app names it, with no wait for the list", async () => {
    const world = open()
    expect(await world.standing(ORIGIN)).toBe(false)
    const app = await active(world)
    expect(await world.standing(ORIGIN)).toBe(true)
    for (const other of ["https://other.example", "*", "null"]) expect(await world.standing(other)).toBe(false)

    value(await app.suspend({}))
    expect(world.rows(`origin:${await hexOf(ORIGIN)}`, "origin_apps")).toHaveLength(1)
    expect(await world.standing(ORIGIN)).toBe(false)
    expect(await app.spend({ kind: "read" })).toMatchObject({ ok: false, code: "client_suspended" })
    expect(await app.addHolder({ holder: "bob" })).toMatchObject({ ok: false, code: "app_not_active" })
    value(await app.reinstate({}))
    expect(await world.standing(ORIGIN)).toBe(true)

    value(await app.update({ owner: "ada", details: { ...details, origins: [AppOrigin.make("https://b.example")] } }))
    expect(await world.standing(ORIGIN)).toBe(false)
    await world.settle()
    expect(await world.standing("https://b.example")).toBe(true)
  })

  // admits: integration: a retired id that could be registered again would hand one app's standing to another's owner
  it("holds a retired id for good, erases the rest, and may be told of one before it arrives", async () => {
    const world = open()
    const app = await active(world)
    value(await app.spend({ kind: "checkout" }))
    expect(await app.retire({ owner: "bob", evenUnknown: true })).toMatchObject({ ok: false, code: "app_not_found" })
    value(await app.retire({ owner: "ada", evenUnknown: false }))
    await world.settle()
    expect(await app.register({ owner: "ada", details })).toMatchObject({ ok: false, code: "client_id_taken" })
    expect(value(await app.standing({}))).toEqual({ clientId: "a1", status: "deleted_retired", origins: [] })
    expect([value(await app.credentials({})), value(await app.read({ owner: "ada" }))]).toEqual([null, null])
    for (const table of ["contact_code", "code_sends", "quota", "notices", "listed_origins"]) expect(world.rows("client:a1", table)).toEqual([])
    expect(JSON.stringify(world.rows("client:a1", "app"))).not.toMatch(/ada|example/)
    expect(value(await app.purge({}))).toMatchObject({ owner: null })

    const early = world.app("early")
    value(await early.retire({ owner: "ada", evenUnknown: true }))
    value(await early.retire({ owner: "ada", evenUnknown: true }))
    expect(await early.register({ owner: "ada", details })).toMatchObject({ ok: false, code: "client_id_taken" })

    const nobody = world.app("nobody")
    expect(value(await nobody.standing({}))).toBeNull()
    expect(await nobody.spend({ kind: "read" })).toMatchObject({ ok: false, status: 401, code: "invalid_client" })
    expect(world.rows("client:nobody", "app")).toEqual([])
    expect(await nobody.listed({})).toMatchObject({ ok: false, code: "wrong_object" })
  })

  // admits: integration: the origin and holder jobs re-run over objects that may already have been told, so a fault on either side of the commit must end the same
  it("tells every other object in the end, whichever side of its commit a call fails on", async () => {
    for (const when of ["before", "after"] as const) {
      const world = open()
      const app = await active(world)
      value(await app.addHolder({ holder: "bob" }))
      const bob = (world.grants as unknown as ByName).getByName("user:bob") as Grants
      const pkce = { challenge: "x".repeat(43), redirectUri: "https://app.example/cb", scopes: ["read"] }
      value(await bob.storeCode({ code: "a".repeat(64), clientId: "a1", ...pkce }))

      const failed = new Set<string>()
      world.onCall((call) => {
        if (!["retireClient", "unlist"].includes(call.method) || call.when !== when || failed.has(call.method)) return
        failed.add(call.method)
        throw new Error("the call was lost")
      })
      value(await app.retire({ owner: "ada", evenUnknown: false }))
      await world.settle()
      expect([...failed].toSorted()).toEqual(["retireClient", "unlist"])
      await world.settle(5 * MINUTE)
      expect(world.rows("client:a1", "grant_holders")).toEqual([])
      expect(world.rows("client:a1", "listed_origins")).toEqual([])
      expect(world.rows("grants/user:bob", "codes")).toEqual([])
      expect(await bob.storeCode({ code: "b".repeat(64), clientId: "a1", ...pkce })).toMatchObject({ ok: false, code: "consent_refused" })
    }
  })

  // admits: integration: holders are told in turn, so one whose object never answers could keep every later one's grants alive
  it("ends the other holders' grants while one holder's object keeps failing, and that one's once it answers", async () => {
    const world = open()
    const app = await active(world)
    for (const holder of ["ann", "bob", "cyd"]) value(await app.addHolder({ holder }))
    world.onCall(({ object, method }) => {
      if (object === "grants/user:ann" && method === "retireClient") throw new Error("the call was lost")
    })
    value(await app.retire({ owner: "ada", evenUnknown: false }))
    await world.settle()
    expect(world.rows("client:a1", "grant_holders")).toMatchObject([{ user_id: "ann" }])
    world.onCall()
    await world.settle(5 * MINUTE)
    expect(world.rows("client:a1", "grant_holders")).toEqual([])
  })

  // admits: integration: one run tells fifty holders, so fifty that keep failing could keep every later one's grants alive
  it("reaches a holder behind fifty that fail, and asks those again only after a wait", async () => {
    const world = open()
    const app = await active(world)
    const failing = Array.from({ length: 50 }, (_, n) => `a${String(n).padStart(2, "0")}`)
    for (const holder of [...failing, "bob"]) value(await app.addHolder({ holder }))
    let asked = 0
    world.onCall(({ object, method }) => {
      if (method !== "retireClient" || object === "grants/user:bob") return
      asked += 1
      throw new Error("the call was lost")
    })
    value(await app.retire({ owner: "ada", evenUnknown: false }))
    await world.settle()
    expect(world.rows("client:a1", "grant_holders")).toHaveLength(50)
    expect(world.rows("grants/user:bob", "_hera_revocations")).toHaveLength(1)
    expect(asked).toBe(50)
    await world.settle(MINUTE)
    expect(asked).toBe(100)
    world.onCall()
    await world.settle(MINUTE)
    expect(world.rows("client:a1", "grant_holders")).toEqual([])
  })

  // admits: integration: origins are told in turn, so one whose object keeps failing could keep the rest shut, or listed
  it("tells an app's other origins while one origin's object keeps failing", async () => {
    const world = open()
    const app = await active(world)
    const [bad, good] = [AppOrigin.make("https://bad.example"), AppOrigin.make("https://good.example")]
    const broken = `origin:${await hexOf(bad)}`
    const lost = ({ object }: Call) => {
      if (object === broken) throw new Error("the call was lost")
    }
    world.onCall(lost)
    value(await app.update({ owner: "ada", details: { ...details, origins: [bad, good] } }))
    await world.settle()
    expect(await world.standing(good)).toBe(true)
    expect(world.rows("client:a1", "listed_origins")).toEqual([{ origin: bad, told: 0 }, { origin: good, told: 1 }])
    world.onCall()
    await world.settle(MINUTE)
    expect(await world.standing(bad)).toBe(true)

    world.onCall(lost)
    value(await app.update({ owner: "ada", details: { ...details, origins: [] } }))
    await world.settle()
    expect(world.rows("client:a1", "listed_origins")).toEqual([{ origin: bad, told: 0 }])
  })

  // admits: integration: an origin that took a call whose answer was lost is in a state its app cannot see
  it("lists an origin again when it was unlisted without the app hearing of it", async () => {
    const world = open()
    const app = await active(world)
    world.onCall(({ method, when }) => {
      if (method === "unlist" && when === "after") throw new Error("the answer was lost")
    })
    value(await app.suspend({}))
    await world.settle()
    world.onCall()
    value(await app.reinstate({}))
    await world.settle(MINUTE)
    expect(await world.standing(ORIGIN)).toBe(true)
  })

  // admits: integration: JSON writes an infinite number as null, and a later schema may refuse what an older one stored
  it("refuses details it could not read back, and ends an app whose details it cannot read", async () => {
    const world = open()
    const app = await active(world)
    expect(await app.update({ owner: "ada", details: { ...details, size: Infinity } })).toMatchObject({ ok: false, status: 400 })
    expect(value(await app.read({ owner: "ada" }))?.details).toEqual(details)
    expect(await world.app("new").register({ owner: "ada", details: { ...details, size: Infinity } })).toMatchObject({ ok: false, status: 400 })

    await active(world, "a2")
    for (const id of ["a1", "a2"]) {
      value(await world.app(id).addHolder({ holder: "bob" }))
      world.run(`client:${id}`, "UPDATE app SET details_json = '{}'")
    }
    expect(await world.app("a2").retire({ owner: "eve", evenUnknown: false })).toMatchObject({ ok: false, code: "app_not_found" })
    expect(value(await app.purge({})).owner).toBe("ada")
    value(await world.app("a2").retire({ owner: "ada", evenUnknown: true }))
    await world.settle()
    for (const id of ["a1", "a2"]) expect(world.rows(`client:${id}`, "grant_holders")).toEqual([])
  })
})

describe("ClientRegistry: an app's day", () => {
  const spend = async (app: Registry, times: number) => {
    let last = await app.spend({ kind: "checkout" })
    for (let n = 1; n < times; n += 1) last = await app.spend({ kind: "checkout" })
    return last.ok ? last.value.bucket : last
  }

  // admits: algorithmic: the cap, the 80% line, the day's end and the 24 hours between two warnings are arithmetic on one clock
  it("is counted to its cap, warned of once in 24 hours, and starts again at midnight UTC", async () => {
    const world = open()
    const app = await active(world)
    expect(await spend(app, 7)).toBe("ok")
    expect(await spend(app, 1)).toBe("warning")
    expect(await spend(app, 2)).toBe("exhausted")
    expect(await spend(app, 1)).toMatchObject({ status: 429, code: "rate_limited", retryAfter: 6400 })
    expect(value(await app.spend({ kind: "read" })).bucket).toBe("ok")
    expect(await app.spend({ kind: "other" as never })).toMatchObject({ ok: false, status: 400 })
    await world.settle()
    expect(world.env.mail).toEqual([{ kind: "quota", clientId: "a1", details }])

    await world.settle(6399_000)
    expect(await spend(app, 1)).toMatchObject({ status: 429 })
    await world.settle(1000)
    expect(await spend(app, 8)).toBe("warning")
    await world.settle()
    expect(world.env.mail).toHaveLength(1)
    await world.settle(DAY - 6400_000)
    expect(await spend(app, 1)).toBe("warning")
    await world.settle()
    expect(world.env.mail).toHaveLength(2)
  })

  // admits: integration: the count, the job and the sender are apart, and an outage of the last must not reach the first
  it("goes on while notices cannot be sent, and drops one that no longer holds", async () => {
    const world = open()
    const app = await active(world)
    world.env.mailDown = true
    expect(await spend(app, 8)).toBe("warning")
    value(await app.suspend({}))
    await world.settle()
    value(await app.reinstate({}))
    expect(await spend(app, 1)).toBe("warning")
    world.env.mailDown = false
    await world.settle(HOUR)
    expect(world.env.mail.map(({ kind }) => kind)).toEqual(["quota"])
    value(await app.suspend({}))
    await world.settle()
    expect(world.env.mail.map(({ kind }) => kind)).toEqual(["quota", "suspended"])
  })
})

async function hexOf(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(text))).toString("hex")
}
