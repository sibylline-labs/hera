import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/** `Hera.queueSend` on a real workerd queue, consumed by `Hera.queueConsumer` with the same schema. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-queue-send")
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "queue-send-worker.ts"), "--outdir", outDir, "--target",
      "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "queue-send-worker.js"),
    compatibilityDate: "2026-07-01",
    queueProducers: { NOTES: { queueName: "notes" } },
    queueConsumers: { notes: { maxBatchSize: 1, maxBatchTimeout: 1 } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

const send = async (id: string, length: number, trace = false): Promise<string> =>
  (await mf!.dispatchFetch("http://send/", { method: "POST", body: JSON.stringify({ id, length, trace }) })).text()

const state = async () => (await (await mf!.dispatchFetch("http://send/state")).json()) as Array<{ id: string }>

describe("Hera.queueSend on workerd", () => {
  // admits: boundary-io: the runtime's serialiser and size limit, and the consumer decoding what it
  // delivers; a fake queue accepts anything
  test("a sent body, traced or at the size limit, is consumed; one byte more is refused", async () => {
    // {"id":"max","text":""} is 22 bytes, and 100 of the 128,000 are metadata.
    const max = 127_900 - 22
    expect(await send("traced", 3, true)).toBe("sent")
    expect(await send("max", max)).toBe("sent")
    expect(await send("big", max + 1)).toBe("payload_too_large")

    const deadline = Date.now() + 15_000
    while ((await state()).length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    expect((await state()).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "max", length: max, traced: false },
      { id: "traced", length: 3, traced: true },
    ])
  }, 30_000)
})
