import { DEFAULT_TEST_TIME_MS } from "../fixtures/test-time.js";
import { makeChoiceRecorder } from "./choices.js";
import { type DstRandom, makeDstRandom } from "./prng.js";
import { type DoStorage, makeMemoryDoStorage } from "./storage.js";
import type {
  DstCheck,
  DstMessage,
  DstNode,
  DstPlan,
  DstPlannedStep,
  DstReply,
  DstRun,
  DstSuite,
  DstSuspend,
  DstTraceEvent,
  DstViolation,
  DstWorld,
} from "./types.js";

const MAX_LATENCY_MS = 20;
const REPLY_TIMEOUT_MS = 50;
/** Slices per run before a handler that never finishes is reported. */
const MAX_SLICES = 20_000;

interface Host<Memory> {
  readonly storage: DoStorage;
  memory: { readonly value: Memory } | undefined;
  skewMs: number;
  upAtMs: number;
}

interface Task<M extends DstMessage, Reply> {
  readonly planned: DstPlannedStep<M>;
  readonly attempt: number;
  readonly copy: number;
  readonly random: DstRandom;
  atMs: number;
  yields: number;
  running: Generator<DstSuspend, Reply, unknown> | undefined;
  resume: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown };
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" && value !== null && typeof (value as { readonly then?: unknown }).then === "function";

/**
 * Runs one plan in virtual time and records its trace. It yields each promise a handler waits on, so the
 * sync and async drivers in `run.ts` share it. Order comes only from the plan: tasks run by time, then
 * step, attempt and copy.
 */
export function* simulateDst<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  plan: DstPlan<M>,
): Generator<PromiseLike<unknown>, DstRun, unknown> {
  const trace: Array<DstTraceEvent> = [];
  const replies: Array<DstReply<M, Reply>> = [];
  const hosts = new Map<string, Host<Memory>>();
  const queue: Array<Task<M, Reply>> = [];
  let nowMs = DEFAULT_TEST_TIME_MS;
  let violation: DstViolation | undefined;
  const recorder = makeChoiceRecorder(plan.seed, plan.choices);
  const { maxSlices } = suite;
  if (maxSlices !== undefined && !(Number.isInteger(maxSlices) && maxSlices > 0)) {
    throw new Error(`DST suite "${suite.name}" needs maxSlices to be a positive integer, got ${maxSlices}`);
  }
  const run = (extra: Pick<DstRun, "violation" | "bounded">): DstRun => {
    const choices = recorder.drawn();
    return { trace, ...extra, ...(choices === undefined ? {} : { choices }) };
  };

  const hostOf = (name: string): Host<Memory> => {
    let host = hosts.get(name);
    if (host === undefined) {
      host = { storage: suite.storage?.(name) ?? makeMemoryDoStorage(), memory: undefined, skewMs: 0, upAtMs: 0 };
      hosts.set(name, host);
    }
    return host;
  };
  const nodeOf = (name = "main"): DstNode<Memory> => {
    const host = hostOf(name);
    host.memory ??= { value: suite.boot(name, host.storage) };
    return { name, storage: host.storage, memory: host.memory.value };
  };
  const world: DstWorld<M, Memory, Reply> = {
    get nowMs() {
      return nowMs;
    },
    node: nodeOf,
    replies,
  };

  const enqueue = (task: Task<M, Reply>): void => {
    const after = queue.findIndex(
      (other) =>
        (other.atMs - task.atMs ||
          other.planned.step - task.planned.step ||
          other.attempt - task.attempt ||
          other.copy - task.copy) > 0,
    );
    queue.splice(after < 0 ? queue.length : after, 0, task);
  };
  const deliver = (planned: DstPlannedStep<M>, atMs: number, attempt: number, copy: number): void =>
    enqueue({
      planned,
      attempt,
      copy,
      random: makeDstRandom(plan.seed, planned.step + 1, attempt, copy),
      atMs,
      yields: 0,
      running: undefined,
      resume: { ok: true, value: undefined },
    });
  const record = (kind: DstTraceEvent["kind"], { planned, attempt, copy }: Task<M, Reply>): void => {
    const { step, actor, node, message } = planned;
    trace.push({ atMs: nowMs, kind, step, actor, node, op: message.op, attempt, copy });
  };
  const lose = (task: Task<M, Reply>, status: "timeout" | "crashed", retryAtMs: number): void => {
    const { planned, attempt, copy } = task;
    record(status === "timeout" ? "timeout" : "killed", task);
    replies.push({ step: planned.step, actor: planned.actor, message: planned.message, attempt, atMs: nowMs, status });
    if (planned.retry) deliver(planned, retryAtMs, attempt + 1, copy);
  };
  const crash = (cause: Task<M, Reply>, downMs: number): void => {
    const host = hostOf(cause.planned.node);
    record("crash", cause);
    host.memory = undefined;
    host.upAtMs = nowMs + downMs;
    // Dropped, not closed: a dead process runs no `finally` block.
    const dead = queue.filter((task) => task.running !== undefined && task.planned.node === cause.planned.node);
    for (const task of dead) queue.splice(queue.indexOf(task), 1);
    for (const task of [cause, ...dead]) lose(task, "crashed", host.upAtMs + task.random.int(0, MAX_LATENCY_MS));
  };
  const check = (checks: Readonly<Record<string, DstCheck<M, Memory, Reply>>>): DstViolation | undefined => {
    for (const [invariant, holds] of Object.entries(checks)) {
      const answer = holds(world);
      if (answer !== true) return { invariant, detail: typeof answer === "string" ? answer : `${invariant} does not hold` };
    }
    return undefined;
  };

  /** Runs `task` to its next suspension, its end or its crash. */
  function* slice(task: Task<M, Reply>): Generator<PromiseLike<unknown>, void, unknown> {
    const { planned, attempt, copy } = task;
    const host = hostOf(planned.node);
    const fault = attempt === 1 && copy === 0 ? planned.fault : undefined;
    if (task.running === undefined) {
      record("start", task);
      if (fault?.kind === "clock-skew") {
        host.skewMs = fault.skewMs;
        record("clock-skew", task);
      }
      if (fault?.kind === "crash" && fault.afterYields === 0) return crash(task, fault.downMs);
      const context = {
        ...nodeOf(planned.node),
        step: planned.step,
        actor: planned.actor,
        attempt,
        now: () => nowMs + host.skewMs,
        random: task.random,
        generate: recorder.generatorFor(planned.step, attempt, copy),
        peer: nodeOf,
      };
      task.running = suite.handle(context, planned.message);
    }
    const { resume, running } = task;
    const result = resume.ok ? running.next(resume.value) : running.throw(resume.error);
    if (result.done === true) {
      if (fault?.kind === "crash") return crash(task, fault.downMs);
      if (fault?.kind === "timeout-after-mutation") {
        return lose(task, "timeout", nowMs + REPLY_TIMEOUT_MS + task.random.int(0, MAX_LATENCY_MS));
      }
      record("reply", task);
      const { step, actor, message } = planned;
      replies.push({ step, actor, message, attempt, atMs: nowMs, status: "ok", value: result.value });
      return;
    }
    task.yields += 1;
    record("yield", task);
    if (fault?.kind === "crash" && task.yields >= fault.afterYields) return crash(task, fault.downMs);
    task.resume = { ok: true, value: undefined };
    if (isThenable(result.value)) {
      try {
        task.resume = { ok: true, value: yield result.value };
      } catch (error) {
        task.resume = { ok: false, error };
      }
    }
    task.atMs = nowMs + (typeof result.value === "number" ? Math.max(0, result.value) : task.random.int(1, MAX_LATENCY_MS));
    enqueue(task);
  }

  suite.onClock?.(nowMs);
  for (const planned of plan.steps) {
    const { fault } = planned;
    const atMs = nowMs + planned.atMs;
    const late = fault?.kind === "delay" || fault?.kind === "reorder" ? fault.delayMs : 0;
    deliver(planned, atMs + late, 1, 0);
    if (fault?.kind === "duplicate") deliver(planned, atMs + fault.delayMs, 1, 1);
  }

  let slices = 0;
  for (let task = queue.shift(); task !== undefined; task = queue.shift()) {
    if (task.atMs > nowMs) {
      nowMs = task.atMs;
      suite.onClock?.(nowMs);
    }
    const { upAtMs } = hostOf(task.planned.node);
    if (upAtMs > nowMs) {
      task.atMs = upAtMs;
      enqueue(task);
      continue;
    }
    slices += 1;
    if (maxSlices !== undefined && slices > maxSlices) return run({ bounded: true });
    if (slices > MAX_SLICES && maxSlices === undefined) {
      violation = { invariant: "quiesces", detail: `still running after ${MAX_SLICES} slices` };
    } else {
      try {
        yield* slice(task);
      } catch (error) {
        violation = { invariant: "handler-threw", detail: String(error) };
      }
      violation ??= check(suite.invariants);
    }
    if (violation !== undefined) {
      record("violation", task);
      return run({ violation });
    }
  }
  violation = suite.settled === undefined ? undefined : check(suite.settled);
  return run(violation === undefined ? {} : { violation });
}
