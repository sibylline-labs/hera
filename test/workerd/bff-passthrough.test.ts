import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/** `Hera.bffPassthrough` between two Workers on workerd, over a real service binding. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-bff-passthrough")
const COOKIES = [
  "sid=1; Path=/; HttpOnly; Secure",
  "refresh=2; Path=/; Expires=Wed, 09 Jun 2032 10:18:14 GMT; HttpOnly",
]

let bound: Miniflare | undefined
let unbound: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const fixture = (name: string) => join(import.meta.dirname, "fixture", `${name}.ts`)
  const build = spawnSync(
    "bun",
    [
      "build",
      fixture("bff-passthrough-portal"),
      fixture("bff-passthrough-upstream"),
      "--outdir",
      outDir,
      "--target",
      "browser",
      "--format",
      "esm",
      "--external",
      "cloudflare:workers",
    ],
    { cwd: repoRoot, encoding: "utf8" }
  )
  expect(build.status, build.stderr).toBe(0)
  const worker = (name: string) => ({
    name,
    modules: true,
    scriptPath: join(outDir, `${name}.js`),
    compatibilityDate: "2026-07-01",
  })
  bound = new Miniflare({
    workers: [
      { ...worker("bff-passthrough-portal"), serviceBindings: { ACCOUNTS: "bff-passthrough-upstream" } },
      worker("bff-passthrough-upstream"),
    ],
  })
  unbound = new Miniflare(worker("bff-passthrough-portal"))
  await Promise.all([bound.ready, unbound.ready])
}, 30_000)

afterAll(async () => {
  await Promise.all([bound?.dispose(), unbound?.dispose()])
})

const browser = {
  cookie: "sid=0",
  origin: "https://portal.example",
  authorization: "Bearer stray",
}

describe("Hera.bffPassthrough on workerd", () => {
  // admits: integration: workerd follows a redirect inside a binding by default, which loses the 302 and its cookies
  test("a sign-in 302 reaches the browser unfollowed, with both Set-Cookie headers", async () => {
    const reply = await bound!.dispatchFetch("https://portal.example/api/auth/callback?code=1", {
      headers: browser,
      redirect: "manual",
    })

    expect(reply.status).toBe(302)
    expect(reply.headers.get("location")).toBe("/landed")
    expect(reply.headers.getSetCookie()).toEqual(COOKIES)
  })

  // admits: integration: a request body streamed across a real binding, and the reply's cookies on the way back
  test("a raw POST and a JSON call cross with their bodies and allowed headers", async () => {
    const raw = await bound!.dispatchFetch("https://portal.example/api/auth/sign-in?next=%2Fhome", {
      method: "POST",
      headers: { ...browser, "content-type": "application/x-www-form-urlencoded" },
      body: "email=a%40b.c",
    })
    expect(raw.status).toBe(201)
    expect(raw.headers.getSetCookie()).toEqual(COOKIES)
    expect(await raw.json()).toEqual({
      method: "POST",
      path: "/api/auth/sign-in?next=%2Fhome",
      headers: {
        cookie: "sid=0",
        origin: "https://portal.example",
        "content-type": "application/x-www-form-urlencoded",
        authorization: null,
      },
      body: "email=a%40b.c",
    })

    const json = await bound!.dispatchFetch("https://portal.example/v1/keys", { headers: browser })
    expect(json.headers.getSetCookie()).toEqual(COOKIES)
    expect(await json.json()).toMatchObject({
      headers: { cookie: "sid=0", "content-type": "application/json", authorization: null },
      body: '{"from":"portal"}',
    })
  })

  // admits: integration: a crashed upstream rejects the binding call with its own error text, which must stop at the portal
  test("a crashed upstream and an unbound portal answer 503 problem+json", async () => {
    const crashed = await bound!.dispatchFetch("https://portal.example/api/auth/crash")
    const missing = await unbound!.dispatchFetch("https://portal.example/api/auth/session")

    for (const reply of [crashed, missing]) {
      expect(reply.status).toBe(503)
      expect(reply.headers.get("content-type")).toContain("application/problem+json")
      const body = await reply.text()
      expect(JSON.parse(body)).toMatchObject({ code: "accounts_unavailable", status: 503 })
      expect(body).not.toContain("hunter2")
    }
  })
})
