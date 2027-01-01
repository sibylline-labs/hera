import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, HeraRevocationLedger, HeraSqlError, type HeraMigration } from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
const RETENTION_MS = 60_000

const MIGRATIONS: ReadonlyArray<HeraMigration> = [
  {
    version: 1,
    name: "001_grants",
    sql: ["CREATE TABLE grants (id TEXT PRIMARY KEY, status TEXT NOT NULL)"],
  },
]

class GrantStoreDO extends Hera.TenantDurableObject.configure({
  service: "grant-store",
  migrations: MIGRATIONS,
  storageCreation: "creating-doors",
}) {
  provision(id: string): Promise<"active" | "revoked"> {
    const now = this.now()
    return this.runDoor(
      "grants.provision",
      [],
      () =>
        Effect.runPromise(
          this.db.transactSync(function* (tx) {
            if (yield* HeraRevocationLedger.isRevoked(tx, "grants", id, now)) {
              return "revoked" as const
            }
            yield* tx.exec("INSERT OR IGNORE INTO grants (id, status) VALUES (?, 'active')", [id])
            return "active" as const
          })
        ),
      { creates: true }
    )
  }

  revoke(id: string, retentionMs: number | null = RETENTION_MS): Promise<void> {
    const now = this.now()
    return this.runDoor(
      "grants.revoke",
      [],
      () =>
        Effect.runPromise(
          this.db
            .transactWithOutbox(function* (tx) {
              yield* HeraRevocationLedger.record(tx, "grants", id, { nowMs: now, retentionMs })
              yield* tx.exec("UPDATE grants SET status = 'revoked' WHERE id = ?", [id])
            })
            .pipe(Effect.asVoid)
        ),
      { creates: true }
    )
  }

  authorize(id: string): Promise<"active" | "missing"> {
    return this.runDoor(
      "grants.authorize",
      [],
      () =>
        Effect.runPromise(
          this.db.transactSync(function* (tx) {
            const [row] = yield* tx.query<{ status: string }>("SELECT status FROM grants WHERE id = ?", [id])
            return row?.status === "active" ? ("active" as const) : ("missing" as const)
          })
        ),
      { uninitialized: () => "missing" as const }
    )
  }
}

describe("HeraRevocationLedger", () => {
  // admits: integration: a revoke arriving on a cold/uninitialised object before provision must still bar the late provision without weakening public non-creating doors
  it("commutes with provision even on an uninitialised Durable Object while keeping public authorize non-creating", async () => {
    const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
    const store = new GrantStoreDO(harness.state, {})

    expect(await store.authorize("run-1")).toBe("missing")
    expect(store.isInitialized()).toBe(false)

    await store.revoke("run-1")
    expect(store.isInitialized()).toBe(true)
    expect(await store.provision("run-1")).toBe("revoked")
    expect(await store.authorize("run-1")).toBe("missing")
  })

  // admits: algorithmic: re-revoking with a shorter retention window must never shrink an existing tombstone
  it("keeps retention monotonic and prunes expired tombstones on the composite alarm", async () => {
    const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
    const store = new GrantStoreDO(harness.state, {})

    await store.revoke("run-a", 120_000)
    await store.revoke("run-a", 10_000)
    await store.revoke("run-perm", null)
    await store.revoke("run-perm", 5_000)

    const aEntry = Effect.runSync(
      store.db.transactSync((tx) => HeraRevocationLedger.read(tx, "grants", "run-a", T0))
    )
    const permEntry = Effect.runSync(
      store.db.transactSync((tx) => HeraRevocationLedger.read(tx, "grants", "run-perm", T0))
    )
    expect(aEntry?.expiresAt).toBe(T0 + 120_000)
    expect(permEntry?.expiresAt).toBeNull()
    expect(harness.setAlarmCalls.at(-1)).toBe(T0 + 120_000)

    harness.setClock(T0 + 120_000)
    await store.alarm()

    expect(await store.provision("run-a")).toBe("active")
    expect(await store.provision("run-perm")).toBe("revoked")
  })

  // admits: boundary-io: isolates namespaces and rejects blank keys or non-finite timestamps fail-closed
  it("isolates namespaces and refuses invalid inputs", async () => {
    const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
    const store = new GrantStoreDO(harness.state, {})
    await store.revoke("seed")

    Effect.runSync(
      store.db.transactSync(function* (tx) {
        yield* HeraRevocationLedger.record(tx, "grants", "k1", { nowMs: T0, retentionMs: RETENTION_MS })
        expect(yield* HeraRevocationLedger.isRevoked(tx, "grants", "k1", T0)).toBe(true)
        expect(yield* HeraRevocationLedger.isRevoked(tx, "routes", "k1", T0)).toBe(false)
      })
    )

    const blank = Effect.runSyncExit(
      store.db.transactSync((tx) => HeraRevocationLedger.record(tx, "  ", "k1", { nowMs: T0 }))
    )
    expect(blank._tag).toBe("Failure")
    if (blank._tag === "Failure") {
      expect(HeraSqlError.is(blank.cause.reasons[0]?._tag === "Fail" ? blank.cause.reasons[0].error : undefined)).toBe(
        true
      )
    }
  })
})
