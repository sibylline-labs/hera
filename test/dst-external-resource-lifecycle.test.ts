import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, HeraResourceFence } from "../src/index"
import { assertDstPassed, replayDstPlan, runDst } from "../src/testing/dst/index"
import {
  EXTERNAL_RESOURCE_LIFECYCLE_OBLIGATION_ID,
  externalResourceLifecycleObligationId,
  externalResourceLifecycleSuite,
  type ResourceFenceAdapter,
  runExternalResourceLifecycleDst,
  runExternalResourceLifecycleReport,
} from "../src/testing/dst/obligations/external-resource-lifecycle/index"
import { sha256HexSync } from "../src/testing/dst/obligations/shared/sha256"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

class SqlFenceDO extends Hera.TenantDurableObject.configure({ service: "sql-fence-dst" }) {}

function makeSqlFenceAdapter(): ResourceFenceAdapter {
  const harness = makeTestDurableObjectState({ initialTimeMs: 1_700_000_000_000 })
  const obj = new SqlFenceDO(harness.state, {})
  return {
    acquire(runId, attemptId, leaseMs, nowMs) {
      const res = Effect.runSync(
        obj.db.transactSync((tx) => HeraResourceFence.acquire(tx, runId, { attemptId, leaseMs, nowMs }))
      )
      return res.ok ? { ok: true, leaseUntil: res.leaseUntil } : { ok: false, leaseUntil: 0 }
    },
    renew(runId, attemptId, leaseMs, nowMs) {
      return Effect.runSync(
        obj.db.transactSync((tx) => HeraResourceFence.renew(tx, runId, attemptId, { leaseMs, nowMs }))
      ).ok
    },
    finish(runId, attemptId) {
      Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.finish(tx, runId, attemptId)))
    },
    abandon(runId, attemptId, fenceUntil, nowMs) {
      Effect.runSync(
        obj.db.transactSync((tx) => HeraResourceFence.abandon(tx, runId, attemptId, { fenceUntil, nowMs }))
      )
    },
    close(runId, nowMs) {
      Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.close(tx, runId, nowMs)))
    },
    drainStatus(runId, nowMs) {
      const status = Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.drainStatus(tx, runId, nowMs)))
      return status.drained ? { drained: true, waitUntilMs: 0 } : { drained: false, waitUntilMs: status.waitUntilMs }
    },
  }
}

describe("external-resource-lifecycle obligation", () => {
  // admits: algorithmic: multi-step timeout/retry/cancel/purge interleavings show only across seeded state-space exploration
  it("passes 1000 of 1000 seeds on the hardened fence and attests it", () => {
    const attestation = runExternalResourceLifecycleDst({
      seed: 1,
      count: 1000,
      mode: "hardened-fence",
      commitSha: "a".repeat(40),
    })
    expect(attestation.results[0]).toMatchObject({
      kind: "external-resource-lifecycle",
      status: "pass",
      seedsRun: 1000,
      obligationId: sha256HexSync("external-resource-lifecycle\ndurable-object\nexternal-resource"),
    })
    expect(EXTERNAL_RESOURCE_LIFECYCLE_OBLIGATION_ID).toBe(
      externalResourceLifecycleObligationId("durable-object", "external-resource")
    )
  }, 120_000)

  // admits: algorithmic: each defect class must fail on its exact invariant, shrink and replay deterministically
  it.each([
    ["scalar-hold-clear-bug", "no-orphan-compute-after-settle"],
    ["missing-revoke-tombstone-bug", "no-late-provision-after-revoke"],
    ["cold-revoke-skip-bug", "no-late-provision-after-revoke"],
    ["early-purge-bug", "no-purge-while-fence-open"],
    ["missing-hop-recheck-bug", "no-second-hop-after-cancel"],
  ] as const)("%s fails on %s, shrinks and replays", (mode, invariant) => {
    const report = runExternalResourceLifecycleReport({ seed: 1, count: 500, mode })
    const found = report.shrunkCounterexample
    expect(found?.invariantViolated).toBe(invariant)
    expect(found?.minimalSteps.length).toBeLessThanOrEqual(5)
    expect(replayDstPlan(externalResourceLifecycleSuite({ mode }), found!.plan).violation?.invariant).toBe(invariant)
    expect(() => assertDstPassed(report)).toThrow(/external-resource-lifecycle/)
  })

  // admits: integration: proves the real SQLite HeraResourceFence passes the same obligation across seeds
  it("holds with the real SQLite HeraResourceFence", () => {
    const byStorage = new WeakMap<object, ResourceFenceAdapter>()
    const fenceFactory = (storage: object): ResourceFenceAdapter => {
      let adapter = byStorage.get(storage)
      if (adapter === undefined) {
        adapter = makeSqlFenceAdapter()
        byStorage.set(storage, adapter)
      }
      return adapter
    }
    const report = runDst(
      externalResourceLifecycleSuite({ mode: "hardened-fence", fenceFactory }),
      { seeds: { start: 1, count: 100 } }
    )
    assertDstPassed(report)
  }, 60_000)
})
