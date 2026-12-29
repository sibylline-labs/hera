import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { freshKey, verifyWithNode } from "../fixtures/p256-keyring.js"

/** HeraJws on workerd: signed by the runtime's WebCrypto, verified here by `node:crypto`. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-jws")
const keys = { v1: freshKey(), v2: freshKey() }
const running: Miniflare[] = []

async function start(ring: string): Promise<Miniflare> {
  const mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "jws-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { ISSUER_KEYRING: ring },
  })
  running.push(mf)
  await mf.ready
  return mf
}

beforeAll(() => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "jws-worker.ts"), "--outdir", outDir, "--target", "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
}, 30_000)

afterAll(async () => {
  await Promise.all(running.map((mf) => mf.dispose()))
})

describe("HeraJws on workerd", () => {
  // admits: boundary-io: the key import, JWK export and signature format are workerd's own, not node's
  test("a token verifies against the served set, and a key of another curve is a 503 with no detail", async () => {
    const payload = JSON.stringify({ sub: "é", iat: 1 })
    const signed = await (await start(`v1:${keys.v1.hex},v2:${keys.v2.hex}`)).dispatchFetch("http://jws/", { method: "POST", body: payload })
    const { jws, jwks } = (await signed.json()) as { jws: string; jwks: { keys: Array<{ kid: string }> } }
    expect(jwks.keys.map((key) => Object.keys(key).sort().join())).toEqual(Array(2).fill("alg,crv,kid,kty,use,x,y"))
    expect(verifyWithNode(jws, jwks.keys.find((key) => key.kid === "v2")!)).toEqual({ header: { alg: "ES256", kid: "v2", typ: "JWT" }, payload })
    expect(verifyWithNode(jws, keys.v2.publicKey)).toBeDefined()

    const refused = await (await start(`v1:${freshKey("P-384").hex}`)).dispatchFetch("http://jws/", { method: "POST", body: payload })
    expect(refused.status).toBe(503)
    expect(await refused.json()).toEqual({
      code: "issuer_keyring_invalid_config",
      reason: "Secret ISSUER_KEYRING keyring entry v1 is not a P-256 PKCS#8 private key",
    })
  }, 20_000)
})
