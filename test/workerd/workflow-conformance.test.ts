/**
 * The 28 `WorkflowEngine` conformance cases of alchemy (Apache-2.0), at
 * github.com/alchemy-run/alchemy commit 6a31f1704a108288c17207dc9c0392f277eb397b,
 * rewritten for `Hera.workflow` on workerd's engine. A comment marks each case where this engine
 * answers differently from an Effect `WorkflowEngine`.
 */
import { afterAll, beforeAll, expect, test } from "vitest"
import { startConformance } from "./workflow-conformance-harness.js"

let flow: Awaited<ReturnType<typeof startConformance>>

beforeAll(async () => {
  flow = await startConformance()
}, 30_000)

afterAll(async () => {
  await flow?.dispose()
})

const T = 30_000
const done = (output: unknown) => ({ status: "complete", output })

// admits: boundary-io: a result or step lost between the engine and `run`
test("runs a workflow and returns its result", async () => {
  await flow.start("greet", { scenario: "greet" })
  expect(await flow.settled("greet")).toMatchObject({ ...done("hello world"), journal: ["greet", "log"] })
}, T)

// admits: boundary-io: a second start that runs the steps again. Production refuses it with `instance.already_exists`; the local engine ignores it
test("starting the same execution twice runs it once", async () => {
  await flow.start("twice", { scenario: "greet" })
  const second = await flow.start("twice", { scenario: "greet" })
  if (second.refused !== undefined) expect(second.refused).toContain("already_exists")
  expect((await flow.settled("twice")).journal).toEqual(["greet", "log"])
}, T)

// admits: boundary-io: an unknown instance answered as a running or finished one
test("a run that was never started reads as not started", async () => {
  expect(await flow.call("status", "never")).toMatchObject({ status: "not_found", journal: [] })
}, T)

// admits: boundary-io: a sleep that replays the step before it
test("sleeps durably between activities", async () => {
  await flow.start("nap", { scenario: "nap", seconds: 1 })
  expect(await flow.settled("nap")).toMatchObject({ ...done("rested"), journal: ["before", "after"] })
}, T)

// admits: boundary-io: a wake-up that inherits its predecessor's backoff and misses the deadline
test("wakes on time after each of several sleeps", async () => {
  await flow.start("naps", { scenario: "naps" })
  expect(await flow.settled("naps")).toMatchObject({ ...done("rested"), journal: ["after"] })
}, T)

// admits: boundary-io: a signal that does not wake the wait it names
test("waits for a signal from outside", async () => {
  await flow.start("approve", { scenario: "approve" })
  await flow.waiting("approve", 1)
  await flow.send("approve", "agent")
  expect(await flow.settled("approve")).toMatchObject({ ...done("approved by agent"), journal: ["requested", "approved:agent"] })
}, T)

// admits: boundary-io: a signal dropped because nothing waited yet
test("a signal sent before the run waits for it completes the wait", async () => {
  await flow.start("early", { scenario: "approve", early: true })
  await flow.send("early", "early")
  expect(await flow.settled("early")).toMatchObject({ ...done("approved by early"), journal: ["requested", "approved:early"] })
}, T)

// admits: boundary-io: a repeated or late signal that changes a settled result
test("a signal sent again, or after the run finished, changes nothing", async () => {
  await flow.start("again", { scenario: "approve" })
  await flow.waiting("again", 1)
  await flow.send("again", "first")
  await flow.send("again", "second")
  await flow.settled("again")
  await flow.send("again", "late")
  expect(await flow.call("status", "again")).toMatchObject({ ...done("approved by first"), journal: ["requested", "approved:first"] })
}, T)

// admits: boundary-io: a typed step failure that skips the rollbacks
test("a typed failure runs compensations", async () => {
  await flow.start("declined", { scenario: "checkout", decline: true })
  const seen = await flow.until("declined", ({ status, journal }) => status === "errored" && journal.includes("release"))
  expect(seen.error).toMatch(/^\[forbidden\] /)
  expect(seen.journal).toEqual(["reserve", "declined", "release"])
}, T)

// admits: boundary-io: a rollback run for a successful instance
test("a successful workflow keeps its steps", async () => {
  await flow.start("charged", { scenario: "checkout" })
  expect(await flow.settled("charged")).toMatchObject({ ...done("charged"), journal: ["reserve", "charged"] })
}, T)

// admits: boundary-io: a defect's text or unstorable field reaching the instance. Differs: the step's retry config applies to a defect
test("a defect in an activity is the run's result, not retried", async () => {
  await flow.start("crash", { scenario: "crash" })
  const seen = await flow.settled("crash")
  expect(seen.status).toBe("errored")
  expect(seen.error).toMatch(/^\[workflow_defect\] /)
  expect(seen.journal).toEqual(["crash", "crash"])
}, T)

// admits: boundary-io: a sleep after retries that inherits their budget
test("retries a run whose activity dies, then wakes on time", async () => {
  await flow.start("flaky", { scenario: "flaky" })
  expect(await flow.settled("flaky")).toMatchObject({ ...done("recovered"), journal: ["attempt", "attempt", "attempt", "after"] })
}, T)

// admits: boundary-io: a terminate that leaves a reservation held
test("interrupting a waiting workflow runs its compensations", async () => {
  await flow.start("hold", { scenario: "hold" })
  await flow.waiting("hold", 1)
  await flow.interrupt("hold")
  const seen = await flow.until("hold", ({ journal }) => journal.includes("release"))
  expect(seen).toMatchObject({ status: "terminated", journal: ["reserve", "release"] })
}, T)

// admits: boundary-io: a terminate sent right behind the first step, before the wait is registered
test("interrupting a workflow on its way to a wait runs its compensations", async () => {
  await flow.start("hold-early", { scenario: "hold" })
  await flow.wrote("hold-early", 1)
  await flow.interrupt("hold-early")
  const seen = await flow.until("hold-early", ({ journal }) => journal.includes("release"))
  expect(seen).toMatchObject({ status: "terminated", journal: ["reserve", "release"] })
}, T)

// admits: boundary-io: a sleeping instance that a terminate cannot end
test("interrupting a sleeping workflow finishes it", async () => {
  await flow.start("sleeping", { scenario: "nap", seconds: 600 })
  await flow.wrote("sleeping", 1)
  await flow.interrupt("sleeping")
  expect(await flow.settled("sleeping")).toMatchObject({ status: "terminated", journal: ["before"] })
}, T)

// admits: boundary-io: a terminate that overwrites a finished result
test("interrupting a finished workflow changes nothing", async () => {
  await flow.start("finished", { scenario: "greet" })
  await flow.settled("finished")
  const seen = await flow.interrupt("finished")
  expect(seen.refused).toContain("cannot_terminate")
  expect(seen).toMatchObject(done("hello world"))
}, T)

// admits: boundary-io: a failure outside any step that skips the rollbacks
test("a failure after a step runs its compensation", async () => {
  await flow.start("abandoned", { scenario: "checkout", abandon: true })
  const seen = await flow.until("abandoned", ({ status, journal }) => status === "errored" && journal.includes("release"))
  expect(seen.error).toMatch(/^\[conflict\] /)
  expect(seen.journal).toEqual(["reserve", "release"])
}, T)

// admits: boundary-io: a transient typed failure ending the step, or retries losing their count
test("retries an activity's typed failure with Activity.retry", async () => {
  await flow.start("retry", { scenario: "retry" })
  expect(await flow.settled("retry")).toMatchObject({
    ...done("succeeded on attempt 3"),
    journal: ["attempt:1", "attempt:2", "attempt:3"],
  })
}, T)

// admits: boundary-io: a caught step defect still failing the instance
test("catches an activity's defect and carries on", async () => {
  await flow.start("recover", { scenario: "recover" })
  expect(await flow.settled("recover")).toMatchObject({ ...done("recovered"), journal: ["fail", "recovered"] })
}, T)

// admits: boundary-io: a wait for a resume that reruns finished steps. Differs: no `SuspendOnFailure`, so `run` catches and waits
test("a run suspended on failure waits, then finishes once resumed", async () => {
  await flow.start("suspends", { scenario: "suspends" })
  await flow.waiting("suspends", 2)
  await flow.send("suspends", null, "resume")
  expect(await flow.settled("suspends")).toMatchObject({ ...done("resumed"), journal: ["reserve", "attempt", "attempt"] })
}, T)

// admits: boundary-io: a terminate of a run waiting after a failure that skips the rollback
test("interrupting a run suspended on failure runs its compensations", async () => {
  await flow.start("suspends-interrupt", { scenario: "suspends" })
  await flow.waiting("suspends-interrupt", 2)
  await flow.interrupt("suspends-interrupt")
  const seen = await flow.until("suspends-interrupt", ({ journal }) => journal.includes("release"))
  expect(seen).toMatchObject({ status: "terminated", journal: ["reserve", "attempt", "release"] })
}, T)

// admits: boundary-io: a stored `Date` coming back as a string. Differs: the sleep is outside the step
test("sleeps durably inside an activity and decodes its result", async () => {
  const startedAt = Date.now()
  await flow.start("wake-in-step", { scenario: "wakeInStep" })
  const seen = await flow.settled("wake-in-step")
  expect(seen.journal).toEqual(["woke", "decoded"])
  expect(Date.parse(seen.output as string)).toBeGreaterThanOrEqual(startedAt + 900)
}, T)

// admits: boundary-io: a wait that unwinds `run`, firing handlers or rollbacks
test("suspending runs finalizers and ensuring, never compensations or catchCause", async () => {
  await flow.start("guarded", { scenario: "guarded" })
  // Differs: a wait holds `run` where it is, so `ensuring` runs once, when the wait ends.
  expect((await flow.waiting("guarded", 1)).journal).toEqual(["reserve"])
  await flow.send("guarded", "agent")
  expect(await flow.settled("guarded")).toMatchObject({
    ...done("guarded for agent"),
    journal: ["reserve", "ensured", "done:agent"],
  })
}, T)

// admits: boundary-io: a replay that picks another winner. Differs: no `Activity.raceAll`, so the race runs inside one step
test("a race returns its first activity, and replays the same winner", async () => {
  await flow.start("race", { scenario: "race" })
  await flow.waiting("race", 1)
  await flow.call("pause", "race")
  await flow.until("race", ({ status }) => status === "paused")
  await flow.call("resume", "race")
  await flow.send("race", "agent")
  expect(await flow.settled("race")).toMatchObject({ ...done("fast"), journal: ["raced:fast"] })
}, T)

// admits: boundary-io: an engine that keeps the winner of raced steps, which would make the `hera-no-step-race` lint rule wrong; only workerd decides what a finished step answers on a replay
test("a race over steps can replay another winner, so lint refuses it", async () => {
  await flow.start("race-steps", { scenario: "raceSteps" })
  await flow.until("race-steps", ({ journal }) => journal.includes("ran:slow"))
  await flow.call("pause", "race-steps")
  await flow.until("race-steps", ({ status }) => status === "paused")
  await flow.call("resume", "race-steps")
  await flow.send("race-steps", "agent")
  expect(await flow.settled("race-steps")).toMatchObject({
    ...done("slow"),
    journal: ["ran:fast", "won:fast", "ran:slow", "won:slow"],
  })
}, T)

// admits: boundary-io: a parent that misses a child's answer while both wait
test("a parent waits for a child that waits for a signal", async () => {
  await flow.start("parent-waiting", { scenario: "parentOfWaiting" })
  await flow.wrote("parent-waiting-child", 1)
  await flow.send("parent-waiting-child", "agent")
  expect(await flow.settled("parent-waiting")).toMatchObject({
    ...done("parent got approved by agent"),
    journal: ["parent:approved by agent"],
  })
  expect((await flow.call("status", "parent-waiting-child")).journal).toEqual(["requested", "approved:agent"])
}, T)

// admits: boundary-io: concurrent steps that lose or swap results
test("runs activities in parallel", async () => {
  await flow.start("fanout", { scenario: "fanout" })
  const seen = await flow.settled("fanout")
  expect(seen).toMatchObject(done(6))
  expect([...seen.journal].sort()).toEqual(["part:1", "part:2", "part:3"])
}, T)

// admits: boundary-io: a child's failure code lost on its way to the parent
test("a child's typed failure reaches its parent", async () => {
  await flow.start("parent-failing", { scenario: "parentOfFailing" })
  expect(await flow.settled("parent-failing")).toMatchObject({
    ...done("child forbidden"),
    journal: ["parent:child forbidden"],
  })
  expect((await flow.call("status", "parent-failing-child")).journal).toEqual(["reserve", "declined", "release"])
}, T)

// admits: boundary-io: a child instance created from a step that never runs or answers
test("runs a child workflow", async () => {
  await flow.start("parent", { scenario: "parent" })
  expect(await flow.settled("parent")).toMatchObject({ ...done("parent got hello child"), journal: ["parent:hello child"] })
  expect((await flow.call("status", "parent-child")).journal).toEqual(["greet", "log"])
}, T)
