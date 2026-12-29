import { type DstRandom, makeDstRandom } from "./prng.js";
import type { DstCommand, DstFault, DstFaultKind, DstMessage, DstPlan, DstPlannedStep, DstSuite } from "./types.js";

const ALL_FAULTS: ReadonlyArray<DstFaultKind> = [
  "delay",
  "reorder",
  "duplicate",
  "timeout-after-mutation",
  "crash",
  "clock-skew",
];
const DEFAULT_FAULT_RATE = 0.25;
/** Below a handler's usual latency, so neighbouring steps overlap. */
const MAX_GAP_MS = 12;
const MAX_DELAY_MS = 200;
const MAX_SKEW_MS = 60_000;

function drawFault(kind: DstFaultKind, random: DstRandom, untilNextMs: number | undefined): DstFault {
  switch (kind) {
    case "delay":
      return { kind, delayMs: random.int(1, MAX_DELAY_MS) };
    case "reorder":
      return { kind, delayMs: (untilNextMs ?? 0) + 1 };
    case "duplicate":
      return { kind, delayMs: random.int(0, MAX_DELAY_MS) };
    case "timeout-after-mutation":
      return { kind };
    case "crash":
      return { kind, afterYields: random.int(0, 3), downMs: random.int(1, MAX_DELAY_MS) };
    case "clock-skew":
      return { kind, skewMs: random.pick([-1, 1]) * random.int(1, MAX_SKEW_MS) };
  }
}

/** The plan of one seed. Stream 0 is the workload's; step `i` draws its time and fault from stream `i + 1`. */
export function makeDstPlan<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  seed: number,
): DstPlan<M> {
  const commands: ReadonlyArray<DstCommand<M>> = suite.generate(makeDstRandom(seed, 0));
  if (commands.length === 0) throw new Error(`DST suite "${suite.name}" generated no steps for seed ${seed}`);
  const kinds = suite.faults?.kinds ?? ALL_FAULTS;
  const rate = suite.faults?.rate ?? DEFAULT_FAULT_RATE;

  const streams = commands.map((_, index) => makeDstRandom(seed, index + 1));
  let clock = 0;
  const times = streams.map((random) => (clock += random.int(0, MAX_GAP_MS)));
  const steps = commands.map((command, step): DstPlannedStep<M> => {
    const random = streams[step]!;
    const atMs = times[step]!;
    const next = times[step + 1];
    const faulty = kinds.length > 0 && random.chance(rate);
    return {
      step,
      actor: command.actor,
      node: command.node ?? "main",
      message: command.message,
      retry: command.retry ?? true,
      atMs,
      ...(faulty ? { fault: drawFault(random.pick(kinds), random, next === undefined ? undefined : next - atMs) } : {}),
    };
  });
  return { seed, steps };
}

/** A fault as one short string, for a counterexample. */
export function describeDstFault(fault: DstFault): string {
  switch (fault.kind) {
    case "timeout-after-mutation":
      return fault.kind;
    case "crash":
      return `crash(after ${fault.afterYields} yields, down ${fault.downMs}ms)`;
    case "clock-skew":
      return `clock-skew(${fault.skewMs}ms)`;
    default:
      return `${fault.kind}(${fault.delayMs}ms)`;
  }
}
