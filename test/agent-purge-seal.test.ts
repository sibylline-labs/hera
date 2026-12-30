import { PiHarness } from "agents/harness/pi"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { Hera, type HeraAgentUpstream } from "../src/server/agent/index.js"
import { HeraSqlError } from "../src/server/durable-object/index.js"
import { HeraAgentTest } from "../src/testing/agent/index.js"
import {
  makeTestDurableObjectState,
  type MakeTestDurableObjectStateOptions,
  type TestDurableObjectHarness,
} from "../src/testing/durable-object/index.js"

function makeAgentState(options?: MakeTestDurableObjectStateOptions): TestDurableObjectHarness {
  const harness = makeTestDurableObjectState(options)
  const kv = new Map<string, unknown>()
  ;(harness.state.storage as unknown as { kv: unknown }).kv = {
    get: (key: string) => kv.get(key),
    put: (key: string, value: unknown) => {
      kv.set(key, value)
    },
    delete: (key: string) => kv.delete(key),
  }
  return harness
}

function listUserTables(harness: TestDurableObjectHarness): ReadonlyArray<string> {
  return (
    harness.sqliteDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

class SealTestAgent extends Hera.agent({
  service: "agent-purge-seal-test",
  agent: "seal_test",
  instructions: "Reply ok.",
  tools: () => [],
  variables: () => ({ get: () => Effect.succeed({ status: "missing" as const }) }) as never,
  egress: () => ({ accountId: "acct_test", gateway: "gw-test", apiKey: Redacted.make("test-key") }),
}) {
  failBeforePurge = false
  holdBeforePurge: Promise<void> | undefined
  resolveModelGate: (() => Promise<void>) | undefined
  disposeCalls = 0

  protected override createEgressUpstream(): HeraAgentUpstream {
    return HeraAgentTest.script([HeraAgentTest.text("ok")])
  }

  protected override async resolveModel() {
    if (this.resolveModelGate !== undefined) {
      await this.resolveModelGate()
      return { id: "gemma-4-26b-a4b-it" as const, fallback: null }
    }
    return { id: "gemma-4-26b-a4b-it" as const, fallback: null }
  }

  exposePi() {
    return this.pi()
  }

  exposeLifecycle() {
    return this.lifecycle
  }

  override async dispose(): Promise<void> {
    this.disposeCalls += 1
    await super.dispose()
  }

  protected override async beforePurge(): Promise<void> {
    await super.beforePurge()
    if (this.holdBeforePurge !== undefined) {
      await this.holdBeforePurge
    }
    if (this.failBeforePurge) {
      throw new Error("teardown drain timed out")
    }
  }
}

describe("Hera.agent purgeStorage idempotence and Pi storage seal", () => {
  // admits: integration: exercises HeraAgentObject.purgeStorage across createDurableObjectPurger, LifecycleAlarmDriver.clear, and JobQueue._tableEnsured
  it("resolves concurrent and second purgeStorage calls without touching dropped cf_agents_jobs, and creates no table on an empty failed purge", async () => {
    const emptyHarness = makeAgentState()
    const emptyAgent = new SealTestAgent(emptyHarness.state, {})
    emptyAgent.failBeforePurge = true
    await expect(emptyAgent.purgeStorage()).rejects.toThrow("teardown drain timed out")
    expect(listUserTables(emptyHarness)).toEqual([])

    const harness = makeAgentState()
    const agent = new SealTestAgent(harness.state, {})
    await agent.exposePi()
    await Effect.runPromise(agent.scheduleDomainAlarm(harness.nowMs() + 5_000))
    expect(listUserTables(harness).some((name) => name === "cf_agents_jobs")).toBe(true)
    expect(listUserTables(harness).some((name) => name.startsWith("pi_"))).toBe(true)

    let release!: () => void
    agent.holdBeforePurge = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = agent.purgeStorage()
    const joined = agent.purgeStorage()
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    await Promise.all([first, joined])

    expect(agent.disposeCalls).toBe(1)
    expect(listUserTables(harness)).toEqual([])

    await expect(agent.purgeStorage()).resolves.toBeUndefined()
    expect(agent.disposeCalls).toBe(1)
    expect(listUserTables(harness)).toEqual([])
    expect(harness.getScheduledAlarm()).toBeNull()
  })

  // admits: integration: verifies host doors and protected accessors fail closed with HeraSqlError once purgeStorage begins and after it finishes
  it("refuses pi(), submit(), cancel(), and lifecycle once purgeStorage has begun and after it finishes", async () => {
    const harness = makeAgentState()
    const agent = new SealTestAgent(harness.state, {})

    let release!: () => void
    agent.holdBeforePurge = new Promise<void>((resolve) => {
      release = resolve
    })
    const purging = agent.purgeStorage()
    await new Promise((resolve) => setTimeout(resolve, 10))

    await expect(agent.exposePi()).rejects.toSatisfy(HeraSqlError.is)
    await expect(agent.submit({ operationId: "op-during", prompt: "hello" })).rejects.toSatisfy(HeraSqlError.is)
    await expect(agent.cancel({ operationId: "op-during" })).rejects.toSatisfy(HeraSqlError.is)
    expect(() => agent.exposeLifecycle()).toThrow()

    release()
    await purging
    expect(listUserTables(harness)).toEqual([])

    await expect(agent.exposePi()).rejects.toSatisfy(HeraSqlError.is)
    await expect(agent.submit({ operationId: "op-after", prompt: "hello" })).rejects.toSatisfy(HeraSqlError.is)
    await expect(agent.cancel({ operationId: "op-after" })).rejects.toSatisfy(HeraSqlError.is)
    expect(() => agent.exposeLifecycle()).toThrow()
    expect(listUserTables(harness)).toEqual([])
  })

  // admits: integration: exercises SealedPiHarness against real PiHarness, PiSession, and PiSessions reopen paths after dispose and deleteAll
  it("refuses pending(), sessions.create(), submit(), and session().messages() on a disposed harness without recreating pi_* tables", async () => {
    const harness = makeAgentState()
    const agent = new SealTestAgent(harness.state, {})
    const piHarness = await agent.exposePi()
    const rootSession = piHarness.session()

    await agent.purgeStorage()
    expect(listUserTables(harness)).toEqual([])

    await expect(piHarness.pending()).rejects.toSatisfy(HeraSqlError.is)
    await expect(piHarness.sessions.create()).rejects.toSatisfy(HeraSqlError.is)
    await expect(piHarness.submit("hello", { operationId: "op-disposed" })).rejects.toSatisfy(HeraSqlError.is)
    await expect(rootSession.messages()).rejects.toSatisfy(HeraSqlError.is)
    expect(listUserTables(harness)).toEqual([])
  })

  // admits: integration: a PiHarness method a later `agents` release adds reopening pi_* tables after dispose; the set is the dependency's prototype, known only at run time.
  it("refuses every PiHarness method that reaches storage on a disposed harness", async () => {
    const harness = makeAgentState()
    const agent = new SealTestAgent(harness.state, {})
    const piHarness = await agent.exposePi()
    await agent.purgeStorage()

    // No storage behind these: handles, in-memory defaults, and Lifecycle hooks that answer quietly when sealed.
    const quiet = new Set(["constructor", "session", "agentDefaults", "agentOverDefaults", "dispose", "onJob", "onJobError"])
    const methods = Object.getOwnPropertyNames(PiHarness.prototype).filter((name) => !quiet.has(name))
    expect(methods).toEqual(expect.arrayContaining(["submit", "signal", "continue", "root", "resetConversation"]))
    for (const name of methods) {
      const method = (piHarness as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]
      await expect(method?.call(piHarness, "1", "x", {}, {}), name).rejects.toSatisfy(HeraSqlError.is)
    }
    expect(listUserTables(harness)).toEqual([])
  })

  // admits: boundary-io: exercises Lifecycle JobDriver.runAlarm async storage.setAlarm -> PiHarness.onStart race over SQLite storage
  it("runs no Pi job in alarm() under a purge and recreates no tables when purgeStorage finishes during armStartupFallback setAlarm", async () => {
    const seedHarness = makeAgentState()
    const seedAgent = new SealTestAgent(seedHarness.state, {})
    await Effect.runPromise(seedAgent.scheduleDomainAlarm(seedHarness.nowMs() + 1_000))

    let pausedOnce = false
    let notifyInSetAlarm!: () => void
    const inSetAlarm = new Promise<void>((resolve) => {
      notifyInSetAlarm = resolve
    })
    let releaseSetAlarm!: () => void
    const setAlarmGate = new Promise<void>((resolve) => {
      releaseSetAlarm = resolve
    })

    const raceHarness = makeAgentState({
      sqliteDb: seedHarness.sqliteDb,
      onSetAlarm: async () => {
        if (!pausedOnce) {
          pausedOnce = true
          notifyInSetAlarm()
          await setAlarmGate
        }
      },
    })
    const wakingAgent = new SealTestAgent(raceHarness.state, {})

    const runningAlarm = wakingAgent.alarm()
    await inSetAlarm
    await wakingAgent.purgeStorage()
    expect(listUserTables(raceHarness)).toEqual([])

    releaseSetAlarm()
    await expect(runningAlarm).resolves.toBeUndefined()
    expect(listUserTables(raceHarness)).toEqual([])
    expect(raceHarness.getScheduledAlarm()).toBeNull()

    await expect(wakingAgent.alarm()).resolves.toBeUndefined()
    expect(listUserTables(raceHarness)).toEqual([])
  })

  // admits: integration: exercises #pinRun and SealedPiHarness across an async model-dial read racing purgeStorage
  it("refuses an in-flight submit() awaiting resolveModel() across purgeStorage without recreating _hera_agent_run_models or pi_* tables", async () => {
    const harness = makeAgentState()
    const agent = new SealTestAgent(harness.state, {})

    let notifyInDial!: () => void
    const inDial = new Promise<void>((resolve) => {
      notifyInDial = resolve
    })
    let releaseDial!: () => void
    const dialGate = new Promise<void>((resolve) => {
      releaseDial = resolve
    })
    agent.resolveModelGate = async () => {
      notifyInDial()
      await dialGate
    }

    const submitting = agent.submit({ operationId: "op-dial-race", prompt: "hello" })
    await inDial
    await agent.purgeStorage()
    expect(listUserTables(harness)).toEqual([])

    releaseDial()
    await expect(submitting).rejects.toSatisfy(HeraSqlError.is)
    expect(listUserTables(harness)).toEqual([])
  })
})
