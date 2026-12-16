import * as Effect from "effect/Effect"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
  Hera,
  HeraAmbient,
  HeraAmbientConfigError,
  HeraAmbientPermit,
  type HeraAmbientFeedback,
  type HeraAmbientPosture,
  type HeraAmbientTrust,
  type HeraAmbientTx,
  type SyncEffect,
} from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = Date.UTC(2026, 11, 16, 12, 0, 0)
const DAY = 86_400_000
const LEASE = 1_000
const TTL = 3 * DAY
const PERMIT = HeraAmbient.permit({ leaseMs: LEASE, proposalTtlMs: TTL })

class Channels extends Hera.KeyedDurableObject.configure({ service: "channels", migrations: [PERMIT.migration(1)] }) {
  tx<A, E>(body: (tx: HeraAmbientTx) => SyncEffect<A, E>): A {
    return Effect.runSync(this.db.transactSync(body))
  }
  posture(posture: HeraAmbientPosture, now = T0): void {
    this.tx((tx) => PERMIT.setPosture(tx, { scope: "c1", posture, actor: "admin" }, now))
  }
  policy(trust: HeraAmbientTrust = "internal", now = T0) {
    return this.tx((tx) => PERMIT.policy(tx, { scope: "c1", trust }, now))
  }
  uninvited(now = T0, trust: HeraAmbientTrust = "internal") {
    return this.tx((tx) => PERMIT.reserve(tx, { scope: "c1", trust, kind: "uninvited" }, now))
  }
  propose(ref: string, now = T0): number {
    return this.tx((tx) =>
      tx.gen(function* () {
        const reserved = yield* PERMIT.reserve(
          tx,
          { scope: "c1", trust: "internal", kind: "proposal", workKind: "ticket", payload: "file it" },
          now
        )
        if (!reserved.granted) return yield* tx.die(new Error(reserved.reason))
        yield* PERMIT.markPosted(tx, reserved.id, ref)
        return reserved.id
      })
    )
  }
  confirm(ref: string, now: number, trust: HeraAmbientTrust = "internal") {
    return this.tx((tx) => PERMIT.claimProposal(tx, { scope: "c1", trust, ref }, now))
  }
  payloads(): ReadonlyArray<string | null> {
    return Effect.runSync(this.db.query<{ payload: string | null }>("SELECT payload FROM ambient_permit_posts ORDER BY id")).map((r) => r.payload)
  }
}

const make = () => new Channels(makeTestDurableObjectState({ idName: "channels", initialTimeMs: T0 }).state, {})

describe("posture", () => {
  // admits: integration: a scope nobody promoted, or one storing a posture this version does not know,
  // must not speak.
  it("is shadow until raised, and for a stored value it does not know", () => {
    const channels = make()
    expect(channels.policy()).toMatchObject({ posture: "shadow", replyFloor: 0.78, workFloor: 0.8 })
    expect(channels.uninvited()).toEqual({ granted: false, reason: "posture" })

    channels.posture("propose")
    expect(channels.uninvited()).toMatchObject({ granted: true })
    expect(channels.tx((tx) => PERMIT.reserve(tx, { scope: "c1", trust: "internal", kind: "autonomous" }, T0))).toEqual({ granted: false, reason: "posture" })

    channels.tx((tx) => tx.exec("UPDATE ambient_permit_scopes SET posture = 'superuser'"))
    expect(channels.policy().posture).toBe("shadow")
  })

  // admits: integration: a scope that became external keeps its stored posture, and would speak or
  // confirm work in front of outsiders.
  it.each<HeraAmbientTrust>(["untrusted", "external", "unheard-of" as HeraAmbientTrust])("reads shadow for a %s scope whatever it stores", (trust) => {
    const channels = make()
    channels.posture("autonomous_safe")
    channels.propose("m1")
    expect(channels.policy(trust)).toMatchObject({ posture: "shadow", storedPosture: "autonomous_safe" })
    expect(channels.uninvited(T0, trust)).toEqual({ granted: false, reason: "trust" })
    expect(channels.tx((tx) => PERMIT.reserve(tx, { scope: "c1", trust, kind: "proposal", workKind: "ticket", payload: "x" }, T0))).toEqual({ granted: false, reason: "trust" })
    expect(channels.confirm("m1", T0, trust)).toBeNull()
    expect(channels.confirm("m1", T0)).not.toBeNull()
  })

  // admits: integration: a post reserved after a mute committed, in the same transaction or a later one.
  it("grants nothing after a mute, and keeps the scope's floors", () => {
    const channels = make()
    channels.tx((tx) => PERMIT.setPosture(tx, { scope: "c1", posture: "propose", actor: "admin", floors: { replyFloor: 0.9 } }, T0))
    const reserved = channels.tx((tx) =>
      tx.gen(function* () {
        yield* PERMIT.mute(tx, "c1", T0)
        return yield* PERMIT.reserve(tx, { scope: "c1", trust: "internal", kind: "uninvited" }, T0)
      })
    )
    expect(reserved).toEqual({ granted: false, reason: "posture" })
    expect(channels.uninvited(T0 + 1)).toEqual({ granted: false, reason: "posture" })
    expect(channels.policy()).toMatchObject({ posture: "shadow", replyFloor: 0.9 })
  })
})

describe("budgets", () => {
  // admits: algorithmic: the spend must count one UTC day, separately per budget, and a post that never
  // went up must give its budget back.
  it("refuses past the day's budget, refunds a release and starts again next UTC day", () => {
    const channels = make()
    channels.posture("propose")
    const first = channels.uninvited()
    channels.uninvited()
    expect(channels.uninvited()).toEqual({ granted: false, reason: "budget" })
    expect(first.granted && channels.tx((tx) => PERMIT.release(tx, first.id))).toBe(true)
    expect(channels.uninvited()).toMatchObject({ granted: true })
    for (let i = 0; i < 5; i += 1) channels.propose(`m${i}`)
    expect(() => channels.propose("m5")).toThrow("budget")
    expect(channels.policy()).toMatchObject({ uninvitedUsedToday: 2, proposalsUsedToday: 5 })

    const midnight = Date.UTC(2026, 11, 17)
    expect(channels.uninvited(midnight - 1)).toEqual({ granted: false, reason: "budget" })
    expect(channels.uninvited(midnight)).toMatchObject({ granted: true })
  })
})

describe("proposals", () => {
  // admits: integration: two confirmations, or a lapsed claimer and its successor, must never both run or
  // settle one proposal.
  it("gives concurrent confirmations one claim and fences a lapsed one out", () => {
    const channels = make()
    channels.posture("propose")
    const id = channels.propose("m1")
    const claims = [channels.confirm("m1", T0), channels.confirm("m1", T0)]
    expect(claims).toEqual([
      { id, attempt: 1, scope: "c1", thread: null, workKind: "ticket", payload: "file it", leaseUntil: T0 + LEASE },
      null,
    ])
    const lapsed = claims[0]!
    expect(channels.confirm("m1", T0 + LEASE - 1)).toBeNull()
    const successor = channels.confirm("m1", T0 + LEASE)
    expect(successor).toMatchObject({ id, attempt: 2 })

    expect(channels.tx((tx) => PERMIT.settleProposal(tx, lapsed, null))).toBe(false)
    expect(channels.confirm("m1", T0 + LEASE + 1)).toBeNull()
    expect(channels.tx((tx) => PERMIT.settleProposal(tx, successor!, { receipt: "T-1" }))).toBe(true)
    expect(channels.payloads()).toEqual([null])
    expect(channels.confirm("m1", T0 + DAY)).toBeNull()
  })

  // admits: integration: failed work must leave its proposal confirmable, and an unposted one must not be.
  it("re-opens a failed proposal and never claims one that was not posted", () => {
    const channels = make()
    channels.posture("propose")
    channels.tx((tx) => PERMIT.reserve(tx, { scope: "c1", trust: "internal", kind: "proposal", workKind: "ticket", payload: "x" }, T0))
    expect(channels.confirm("m1", T0)).toBeNull()
    channels.propose("m1")
    const failed = channels.confirm("m1", T0)
    channels.tx((tx) => PERMIT.settleProposal(tx, failed!, null))
    expect(channels.confirm("m1", T0)).toMatchObject({ attempt: 2, payload: "file it" })
  })

  // admits: integration: a proposal nobody confirms must not keep its payload, and a live claim must not
  // lose it mid-run.
  it("deletes an unconfirmed payload at its expiry, after any live lease", () => {
    const channels = make()
    channels.posture("propose")
    channels.propose("m1")
    channels.propose("m2")
    expect(channels.tx((tx) => PERMIT.nextExpiryAt(tx))).toBe(T0 + TTL)
    expect(channels.confirm("m2", T0 + TTL - 1)).not.toBeNull()
    expect(channels.tx((tx) => PERMIT.expire(tx, T0 + TTL))).toBe(1)
    expect(channels.payloads()).toEqual(["file it"])
    expect(channels.confirm("m1", T0 + TTL)).toBeNull()

    const leaseEnd = T0 + TTL - 1 + LEASE
    expect(channels.tx((tx) => PERMIT.nextExpiryAt(tx))).toBe(leaseEnd)
    expect(channels.tx((tx) => PERMIT.expire(tx, leaseEnd))).toBe(1)
    expect(channels.payloads()).toEqual([])
    expect(channels.tx((tx) => PERMIT.nextExpiryAt(tx))).toBeNull()
  })
})

describe("social backoff", () => {
  // admits: algorithmic: any run of feedback must keep every number inside its bounds.
  it("keeps the floors and budget inside their bounds for any feedback", () => {
    const { bounds } = HeraAmbientPermit.BACKOFF_DEFAULTS
    const step = fc.tuple(
      fc.constantFrom<HeraAmbientFeedback>("positive", "negative", "ignored"),
      fc.constantFrom("uninvited" as const, "proposal" as const, "autonomous" as const)
    )
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        let floors = { replyFloor: 0.78, workFloor: 0.8, dailyUninvitedBudget: 2 }
        for (const [feedback, kind] of steps) {
          floors = HeraAmbientPermit.calibrateFloors(floors, feedback, kind)
          for (const name of ["replyFloor", "workFloor", "dailyUninvitedBudget"] as const) {
            expect(floors[name]).toBeGreaterThanOrEqual(bounds[name].min)
            expect(floors[name]).toBeLessThanOrEqual(bounds[name].max)
          }
        }
      })
    )
  })

  // admits: integration: one post's repeated reactions must not stack, and the work floor moves only for work.
  it("moves a scope once per post", () => {
    const channels = make()
    channels.posture("propose")
    const reserved = channels.uninvited()
    channels.tx((tx) => PERMIT.markPosted(tx, reserved.granted ? reserved.id : 0, "r1"))
    channels.propose("m1")
    const feedback = (ref: string, value: HeraAmbientFeedback) =>
      channels.tx((tx) => PERMIT.recordFeedback(tx, { scope: "c1", ref }, value, T0))

    expect(feedback("r1", "negative")).toEqual({ replyFloor: 0.85, workFloor: 0.8, dailyUninvitedBudget: 1 })
    expect(feedback("r1", "negative")).toBeNull()
    expect(feedback("nobody", "negative")).toBeNull()
    expect(feedback("m1", "ignored")).toEqual({ replyFloor: 0.9, workFloor: 0.85, dailyUninvitedBudget: 0 })
    expect(channels.uninvited()).toEqual({ granted: false, reason: "budget" })
  })
})

describe("HeraAmbientPermit.define", () => {
  // admits: algorithmic: a step that loosens on bad feedback, or a default outside its bounds, inverts the backoff.
  it("refuses options that would invert or escape the backoff", () => {
    expect(() => HeraAmbient.permit({ steps: { negative: { floor: -0.1, budget: 0 } } })).toThrow(HeraAmbientConfigError)
    expect(() => HeraAmbient.permit({ steps: { ignored: { floor: 0, budget: 1 } } })).toThrow(HeraAmbientConfigError)
    expect(() => HeraAmbient.permit({ defaults: { replyFloor: 0.5 } })).toThrow(HeraAmbientConfigError)
    expect(() => HeraAmbient.permit({ bounds: { workFloor: { min: 0.9, max: 0.8 } } })).toThrow(HeraAmbientConfigError)
  })
})
