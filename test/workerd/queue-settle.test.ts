import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/**
 * `Hera.queueConsumer({ settle })` on a real workerd queue. The runtime acks any message a resolved
 * handler left unsettled, so only a redelivery here shows that a failed one was really retried.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-queue-settle")
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "queue-settle-worker.ts"), "--outdir", outDir, "--target",
      "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "queue-settle-worker.js"),
    compatibilityDate: "2026-07-01",
    queueProducers: { GROUPS: { queueName: "groups" }, MESSAGES: { queueName: "messages" } },
    queueConsumers: {
      groups: { maxBatchSize: 5, maxBatchTimeout: 1, maxRetries: 3 },
      messages: { maxBatchSize: 4, maxBatchTimeout: 1, maxRetries: 3 },
    },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

interface State {
  readonly deliveries: ReadonlyArray<string>
  readonly slugs: ReadonlyArray<string>
}

const post = (path: string, bodies: ReadonlyArray<unknown>) =>
  mf!.dispatchFetch(`http://settle${path}`, { method: "POST", body: JSON.stringify(bodies) })

/** Waits for `count` deliveries of `ids`, then long enough for an unwanted redelivery to show. */
async function deliveriesOf(ids: ReadonlyArray<string>, count: number): Promise<State> {
  const read = async (): Promise<State> => {
    const state = (await (await mf!.dispatchFetch("http://settle/state")).json()) as State
    return { ...state, deliveries: state.deliveries.filter((d) => ids.includes(d.split("#")[0] ?? "")) }
  }
  const deadline = Date.now() + 15_000
  while ((await read()).deliveries.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  return read()
}

describe("Hera.queueConsumer settle modes on workerd", () => {
  // admits: boundary-io: per-message ack and retry against the runtime's own broker, which acks what
  // a resolved handler left unsettled; an in-process double cannot show that
  test("a mixed batch: the bad message and the group that landed stay acked, the failed group comes back alone", async () => {
    const bad = { id: "bad", org: 7 }
    const event = (id: string, org: string) => ({ id, org })
    await post("/groups", [event("d1", "down"), event("u1", "up"), bad, event("d2", "down"), event("u2", "up")])
    const { deliveries, slugs } = await deliveriesOf(["d1", "u1", "bad", "d2", "u2"], 7)
    expect(deliveries).toEqual(["d1#1", "u1#1", "bad#1", "d2#1", "u2#1", "d1#2", "d2#2"])
    expect(slugs).toEqual(["hera.queue.message_retry", "hera.queue.message_invalid"])
  }, 30_000)

  // admits: boundary-io: the same broker over a defect and an interrupted fiber; resolving with either
  // unsettled would lose it with no error, and stopping there would hold back the messages behind it
  test("a defect and an interrupted handler come back, and the messages around them do not", async () => {
    const ids = ["defect", "done", "stop", "behind"]
    await post("/messages", ids.map((id) => ({ id, org: "a" })))
    const { deliveries } = await deliveriesOf(ids, 6)
    expect([...deliveries].sort()).toEqual([
      "behind#1", "defect#1", "defect#2", "done#1", "stop#1", "stop#2",
    ])
  }, 30_000)
})
