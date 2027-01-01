import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { AppOrigin, exactOriginCors, type HeraEdgeCacheStore, readThrough } from "../src/server/edge/index"

const A = "https://a.example"
const LOCAL = "http://localhost:5173"

const asked = (origin: string | null, method = "GET") =>
  new Request("https://api.example/v1", {
    method,
    headers: {
      ...(origin === null ? {} : { origin }),
      ...(method === "OPTIONS" ? { "access-control-request-method": "GET" } : {}),
    },
  })

describe("exactOriginCors", () => {
  // admits: integration: a reply, a refusal, a defect, a preflight and a failed lookup leave by different branches, and each must be dressed
  it("dresses every exit for the caller who asked, and for nobody when the registry does not say yes", async () => {
    const defects: unknown[] = []
    const door = (registry: (origin: string) => Effect.Effect<boolean, unknown>, allowLoopback = false) =>
      exactOriginCors({
        isRegistered: registry,
        allowLoopback,
        methods: ["GET"],
        requestHeaders: ["authorization"],
        exposeHeaders: ["retry-after"],
        onDefect: (defect) => Effect.sync(() => void defects.push(defect)),
      })
    const known = (origin: string) => Effect.succeed(origin === A || origin === LOCAL)
    const ask = (request: Request, serve: Effect.Effect<Response>, by = door(known)) => Effect.runPromise(by.respond(request, serve))
    const inner = (status: number) =>
      Effect.sync(
        () =>
          new Response("{}", {
            status,
            headers: { "access-control-allow-origin": "*", "access-control-allow-credentials": "true", vary: "Accept" },
          })
      )

    for (const status of [200, 404, 503]) {
      const mine = await ask(asked(A), inner(status))
      expect([mine.status, mine.headers.get("access-control-allow-origin"), mine.headers.get("vary")]).toEqual([status, A, "Accept, Origin"])
      expect(mine.headers.get("access-control-allow-credentials")).toBeNull()
      expect(mine.headers.get("access-control-expose-headers")).toBe("retry-after")
      for (const origin of ["https://c.example", "null", `${A}/`, `${A}.evil.example`, "https://A.example", "*", null]) {
        const theirs = await ask(asked(origin), inner(status))
        expect([origin, theirs.status, theirs.headers.get("access-control-allow-origin")]).toEqual([origin, status, null])
        expect(theirs.headers.get("vary")).toBe("Accept, Origin")
      }
    }

    const broken = await ask(asked(A), Effect.die(new Error("a secret")))
    expect([broken.status, broken.headers.get("access-control-allow-origin")]).toEqual([503, A])
    expect(await broken.text()).not.toContain("a secret")
    expect(defects).toHaveLength(1)

    const never = Effect.die(new Error("a preflight is not served"))
    const preflight = await ask(asked(A, "OPTIONS"), never)
    expect([preflight.status, preflight.headers.get("access-control-allow-origin"), preflight.headers.get("access-control-allow-methods")]).toEqual([204, A, "GET"])
    expect((await ask(asked("https://c.example", "OPTIONS"), never)).headers.get("access-control-allow-origin")).toBeNull()

    for (const failing of [() => Effect.fail("down"), () => Effect.die("broken"), () => { throw new Error("thrown") }]) {
      expect((await ask(asked(A), inner(200), door(failing))).headers.get("access-control-allow-origin")).toBeNull()
    }
    expect((await ask(asked(LOCAL), inner(200))).headers.get("access-control-allow-origin")).toBeNull()
    expect((await ask(asked(LOCAL), inner(200), door(known, true))).headers.get("access-control-allow-origin")).toBe(LOCAL)
  })

  // admits: algorithmic: the pattern is the whole of what an origin may be, and a near miss is how one is forged
  it("takes an origin only as a browser writes it", () => {
    const is = Schema.is(AppOrigin)
    for (const origin of [A, "https://a.b-c.example:8443", LOCAL, "http://127.0.0.1"]) expect([origin, is(origin)]).toEqual([origin, true])
    for (const origin of [
      "http://a.example", "https://a.example/", "https://a.example:0", "https://*.example", "https://user@a.example", "https://a.example\n",
      "https://localhost", "https://10.0.0.1", "http://localhost.evil.example", "http://127.0.0.10", "https://-a.example", "https://a..example", "",
    ]) expect([origin, is(origin)]).toEqual([origin, false])
  })
})

describe("originFreeEdgeCache", () => {
  // admits: integration: the cache, the fetch and the write after the reply fail apart, and none may reach the caller
  it("serves through an outage of the cache, and stores nothing but a 200", async () => {
    const stored: string[] = []
    const tasks: Promise<unknown>[] = []
    const cache = (match: HeraEdgeCacheStore["match"]): HeraEdgeCacheStore => ({
      match,
      put: async (key, reply) => {
        stored.push(`${key.url} ${[...reply.headers].map((h) => h.join("=")).join(";")}`)
        throw new Error("full")
      },
    })
    const ctx = { waitUntil: (task: Promise<unknown>) => void tasks.push(task) }
    const read = (status: number, match: HeraEdgeCacheStore["match"]) =>
      readThrough({ url: "https://api.example/v1?b=2&a=1#x", seconds: 30, ctx, cache: cache(match) }, async () =>
        new Response("data", { status, headers: { "set-cookie": "s=1", "access-control-allow-origin": A, "content-type": "text/plain" } })
      )
    const ok = await read(200, () => Promise.reject(new Error("down")))
    expect([await ok.text(), ok.headers.get("set-cookie"), ok.headers.get("access-control-allow-origin")]).toEqual(["data", null, null])
    expect((await read(404, async () => undefined)).status).toBe(404)
    await Promise.all(tasks)
    expect(stored).toEqual(["https://api.example/v1?a=1&b=2 cache-control=public, s-maxage=30;content-type=text/plain"])
  })
})
