import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** HeraDurableSocket over workerd's own hibernation: the object is evicted while its sockets stay open. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-durable-socket")
const NAME = "org:01ARZ3NDEKTSV4RRFFQ69G5FAV"

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "durable-socket-worker.ts"),
      "--outdir",
      outDir,
      "--target",
      "browser",
      "--format",
      "esm",
      "--external",
      "cloudflare:workers",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    name: "live",
    modules: true,
    scriptPath: join(outDir, "durable-socket-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { ORG: { className: "LiveOrg", useSQLite: true } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

const hibernate = () => mf!.unsafeEvictDurableObject("live", "LiveOrg", { name: NAME, webSockets: "hibernate" })

async function call<A>(path: string): Promise<A> {
  const response = await mf!.dispatchFetch(`http://live${path}`)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as A
}

async function connect(query: string) {
  const { webSocket: ws } = await mf!.dispatchFetch(`http://live/ws?${query}`, { headers: { upgrade: "websocket" } })
  if (ws === null) throw new Error("the upgrade was refused")
  const inbox: Array<string> = []
  const waiting: Array<(text: string) => void> = []
  ws.addEventListener("message", ({ data }) => {
    const take = waiting.shift()
    if (take === undefined) inbox.push(String(data))
    else take(String(data))
  })
  const closed = new Promise<readonly [number, string]>((resolve) => {
    ws.addEventListener("close", ({ code, reason }) => resolve([code, reason]))
  })
  ws.accept()
  const next = (): Promise<string> => {
    const text = inbox.shift()
    return text === undefined ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(text)
  }
  return { ws, next, closed }
}

type Observed = {
  readonly closes: ReadonlyArray<{ readonly member: string; readonly orphanedTags: ReadonlyArray<string> }>
  readonly tables: ReadonlyArray<string>
  readonly edge: string | null
}
const event = (n: number) => JSON.stringify({ type: "event", seq: n, event: { n } })

/** Waits for the object's close handler, which runs after the client has seen the close. */
async function closesSeen(count: number): Promise<Observed["closes"]> {
  for (;;) {
    const { closes } = await call<Observed>("/observe")
    if (closes.length >= count) return closes
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// admits: boundary-io: an attachment, a tag or the edge pair lost with the instance, or a ping that wakes it; only workerd hibernates a socket
test("a hibernated socket is pinged at the edge, keeps its attachment, and is replaced by tag", async () => {
  const first = await connect("member=ada")
  expect(await call<Observed>("/observe")).toEqual({ closes: [], tables: [], edge: "ping" })

  await hibernate()
  first.ws.send("ping")
  expect(await first.next()).toBe("pong")
  const pongAt = Date.now()
  await new Promise((resolve) => setTimeout(resolve, 50))
  first.ws.send(JSON.stringify({ type: "who" }))
  const you = JSON.parse(await first.next()) as { readonly born: number }
  expect(you).toMatchObject({ type: "you", member: "ada", dated: true })
  // The instance that answered was built for the frame, not for the ping.
  expect(you.born).toBeGreaterThan(pongAt)

  await hibernate()
  const second = await connect("member=ada")
  expect(await first.closed).toEqual([1000, "replaced"])
  expect(await closesSeen(1)).toEqual([{ member: "ada", orphanedTags: [] }])
  second.ws.send("{")
  expect(await second.next()).toBe('{"type":"error","code":"bad_frame","reason":"not_json"}')
  second.ws.close(4001, "bye")
  expect(await second.closed).toEqual([4001, ""])
  expect((await closesSeen(2))[1]).toEqual({ member: "ada", orphanedTags: ["member:ada"] })
}, 20_000)

// admits: boundary-io: events that die with the instance, or a purge that leaves clients or the table behind
test("a client resumes from the stored events after a wake, and a purge ends it", async () => {
  for (const n of [1, 2, 3]) await call(`/publish?n=${n}`)
  await hibernate()
  const current = await connect("member=bob&cursor=1")
  expect(await current.next()).toBe(event(2))
  expect(await current.next()).toBe(event(3))
  const behind = await connect("member=eve&cursor=0")
  expect(await behind.next()).toBe('{"type":"resync","floor":2,"head":3}')
  expect(await call("/publish?n=4")).toEqual({ seq: 4, sent: 2, dropped: 0 })
  expect(await current.next()).toBe(event(4))

  await call("/purge")
  expect(await current.closed).toEqual([1001, "going away"])
  expect(await behind.closed).toEqual([1001, "going away"])
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect((await call<Observed>("/observe")).tables).toEqual([])
}, 20_000)
