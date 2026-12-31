import type { TelemetryCarrier, TelemetryContext } from "@earendil-works/pi-telemetry"
import { describe, expect, it } from "vitest"
import { RunScope } from "../src/server/agent/host/run-scope.js"
import { type CapturedOtlpSpan } from "../src/testing/telemetry/index.js"
import { rig } from "./agent-telemetry-helpers.js"

const chat = (model: string) => ({ name: "pi.ai.request", attributes: { provider: "g", model, api: "a" } })

/** Parent ids among `spans` that no span in `spans` carries, besides `allowed`. */
function dangling(spans: ReadonlyArray<CapturedOtlpSpan>, allowed: ReadonlyArray<string> = []): ReadonlyArray<string> {
  const ids = new Set([...spans.map((s) => s.spanId), ...allowed])
  return spans.map((s) => s.parentSpanId).filter((id): id is string => id !== undefined && !ids.has(id))
}

/** Pi's submit: a non-GenAI span whose carrier the task records (`pi_tasks.record.trace`). */
async function submit(context: TelemetryContext): Promise<TelemetryCarrier> {
  let carrier: TelemetryCarrier | undefined
  await context.startSpan({ name: "pi.durable.submit", attributes: { "conversation.id": 1 } }, async (span) => {
    carrier = span.propagation!.inject(span)
  })
  return carrier!
}

describe("agent GenAI spans never point at a dropped span", () => {
  // admits: a chat flushed while its phase is open, then the phase dropped, leaving the chat orphaned; flush timing is runtime
  it("a run across flushes exports one trace with no dangling parent", async () => {
    const r = rig()
    const { context } = r.telemetry
    const task = await submit(context)
    await r.telemetry.flush()
    await context.propagation!.extract(task).startSpan({ name: "pi.durable.phase", attributes: { phase: "model" } }, async (phase) => {
      await phase.startSpan(chat("m"), async () => {})
      await r.telemetry.flush()
    })
    await context.propagation!.extract(task).startSpan({ name: "pi.durable.phase", attributes: { phase: "tool" } }, async (phase) => {
      phase.setAttributes({ "tool.name": "t1" })
    })
    await r.telemetry.flush()
    r.telemetry.invokeAgent({ agent: "a", conversationId: 1, parent: task, startMs: 1, endMs: 2 })
    await r.settle()
    await r.telemetry.flush()
    const spans = r.spans()
    expect(spans.map((s) => s.name).sort()).toEqual(["chat m", "execute_tool t1", "invoke_agent a"])
    expect(dangling(spans)).toEqual([])
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1)
    expect(spans[0]!.traceId).toBe(task["traceparent"]!.split("-")[1])
  })

  // admits: a task carrier written before an eviction naming a span the new isolate never saw; isolate lifetime is runtime
  it("a carrier from an earlier isolate parents nothing on its dropped span", async () => {
    const task = await submit(rig().telemetry.context)
    const r = rig()
    const { context } = r.telemetry
    await context.propagation!.extract(task).startSpan({ name: "pi.durable.phase", attributes: { phase: "model" } }, async (phase) => {
      await phase.startSpan(chat("m"), async () => {})
    })
    r.telemetry.invokeAgent({ agent: "a", conversationId: 1, parent: task, startMs: 1, endMs: 2 })
    await r.settle()
    const spans = r.spans()
    expect(spans).toHaveLength(2)
    expect(dangling(spans)).toEqual([])
    expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([task["traceparent"]!.split("-")[1]]))
  })

  // admits: a child task carried from a phase that ended dropped in an earlier isolate; phase fate is known only at its end
  it("a child task carried from a phase parents nothing on that phase in a later isolate", async () => {
    const first = rig().telemetry.context
    const task = await submit(first)
    let child: TelemetryCarrier | undefined
    await first.propagation!.extract(task).startSpan({ name: "pi.durable.phase", attributes: { phase: "plan" } }, async (phase) => {
      child = first.propagation!.inject(phase)
    })
    const r = rig()
    await r.telemetry.context.propagation!.extract(child!).startSpan({ name: "pi.durable.phase", attributes: { phase: "model" } }, async (phase) => {
      await phase.startSpan(chat("m"), async () => {})
    })
    await r.telemetry.flush()
    const spans = r.spans()
    expect(spans.map((s) => s.name)).toEqual(["chat m"])
    expect(dangling(spans)).toEqual([])
    expect(spans[0]!.traceId).toBe(task["traceparent"]!.split("-")[1])
  })

  // admits: the rule severing a caller's own exported span passed as the run's parent; carriers are runtime data
  it("a carrier Hera did not write stays the parent", async () => {
    const r = rig()
    const remote = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`
    r.telemetry.invokeAgent({ agent: "a", conversationId: 1, parent: { traceparent: remote }, startMs: 1, endMs: 2 })
    await r.settle()
    const [span] = r.spans()
    expect(span!.traceId).toBe("c".repeat(32))
    expect(span!.parentSpanId).toBe("d".repeat(16))
  })
})

/** A model phase with one chat, on the task `task` carries. */
const modelPhase = (context: TelemetryContext, task: TelemetryCarrier) =>
  context.propagation!.extract(task).startSpan({ name: "pi.durable.phase", attributes: { phase: "model" } }, async (phase) => {
    await phase.startSpan(chat("m"), async () => {})
    return context.propagation!.inject(phase)!
  })

describe("a run started before its spans is their one root", () => {
  // admits: algorithmic: a child task's carrier losing the run, or the run losing its caller, once each step runs in a new isolate; ids are runtime data
  it("keeps the run span and its caller's parent through a submission, a task and a child task", async () => {
    const r = rig()
    const caller = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`
    const run = r.telemetry.startRun({ parent: { traceparent: caller } })
    const task = await submit(r.telemetry.context.propagation!.extract(run))
    const child = await modelPhase(r.telemetry.context, task)
    const later = rig()
    await modelPhase(later.telemetry.context, child)
    later.telemetry.invokeAgent({ agent: "a", conversationId: 1, run: child, startMs: 1, endMs: 2 })
    await later.settle()
    await Promise.all([r.telemetry.flush(), later.telemetry.flush()])
    const spans = [...r.spans(), ...later.spans()]
    const root = spans.find((s) => s.name === "invoke_agent a")!
    expect([root.traceId, root.parentSpanId]).toEqual(["c".repeat(32), "d".repeat(16)])
    expect(spans.filter((s) => s.name === "chat m").map((s) => [s.traceId, s.parentSpanId])).toEqual([
      [root.traceId, root.spanId],
      [root.traceId, root.spanId],
    ])
  })

  // admits: algorithmic: a nested run ending with its parent run's span id, or a run in flight across the upgrade gaining a parent nobody exports
  it("nests a run under another's carrier, and treats an unstarted run's carrier as a parent", async () => {
    const r = rig()
    const outer = r.telemetry.startRun()
    r.telemetry.invokeAgent({ agent: "inner", conversationId: 1, run: r.telemetry.startRun({ parent: outer }), startMs: 1, endMs: 2 })
    r.telemetry.invokeAgent({ agent: "nested", conversationId: 1, parent: outer, startMs: 1, endMs: 2 })
    r.telemetry.invokeAgent({ agent: "outer", conversationId: 1, run: outer, startMs: 1, endMs: 2 })
    const unstarted = await submit(r.telemetry.context)
    r.telemetry.invokeAgent({ agent: "old", conversationId: 1, run: unstarted, startMs: 1, endMs: 2 })
    await r.settle()
    const by = Object.fromEntries(r.spans().map((s) => [s.name.split(" ")[1]!, s]))
    expect(new Set(r.spans().map((s) => s.spanId)).size).toBe(4)
    expect([by.inner!.parentSpanId, by.nested!.parentSpanId]).toEqual([by.outer!.spanId, by.outer!.spanId])
    expect([by.outer!.parentSpanId, by.old!.parentSpanId]).toEqual([undefined, undefined])
    expect(by.old!.traceId).toBe(unstarted["traceparent"]!.split("-")[1])
  })

  // admits: algorithmic: two submissions in flight swapping runs, or work Pi starts during a submission joining its run; async interleaving is runtime
  it("RunScope puts only the submission it wraps under the run", async () => {
    const { telemetry } = rig()
    const scope = new RunScope()
    const context = scope.over(telemetry.context)!
    const [a, b] = [telemetry.startRun(), telemetry.startRun()]
    const admit = async (ms: number) => {
      await new Promise((resolve) => setTimeout(resolve, ms))
      return [await submit(context), await submit(context)]
    }
    const [[ofA, afterA], [ofB], [plain]] = await Promise.all([
      scope.within(a, () => admit(5)),
      scope.within(b, () => admit(1)),
      scope.within(undefined, () => admit(3)),
    ])
    expect([ofA!["hera.run"], ofB!["hera.run"]]).toEqual([a["hera.run"], b["hera.run"]])
    expect([afterA!["hera.run"], plain!["hera.run"]]).toEqual([undefined, undefined])
  })
})
