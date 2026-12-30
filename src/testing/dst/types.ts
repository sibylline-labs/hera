import type { DstArbitrary } from "./arbitrary.js";
import type { DstRandom } from "./prng.js";
import type { DoStorage } from "./storage.js";

/** One message: `op` names it in traces, the other fields are the suite's own. */
export interface DstMessage {
  readonly op: string;
}

/** One delivery a suite asks for. Its index in the generated list is its step number. */
export interface DstCommand<M extends DstMessage> {
  /** Who sends it. */
  readonly actor: string;
  /** The node that handles it (default `"main"`). Each node has its own storage, memory and clock. */
  readonly node?: string | undefined;
  readonly message: M;
  /** Whether the sender delivers it again after a lost reply or a crash (default `true`). */
  readonly retry?: boolean | undefined;
}

export type DstFault =
  /** The delivery arrives late. */
  | { readonly kind: "delay"; readonly delayMs: number }
  /** The delivery arrives after the step sent next. */
  | { readonly kind: "reorder"; readonly delayMs: number }
  /** A second copy arrives, possibly while the first still runs. */
  | { readonly kind: "duplicate"; readonly delayMs: number }
  /** The handler finishes and its writes stay, but the sender sees a timeout. */
  | { readonly kind: "timeout-after-mutation" }
  /** The node dies after the handler's `afterYields`-th suspension, or before its reply if it has fewer. */
  | { readonly kind: "crash"; readonly afterYields: number; readonly downMs: number }
  /** The node's clock is off by `skewMs` from this delivery on. */
  | { readonly kind: "clock-skew"; readonly skewMs: number };

export type DstFaultKind = DstFault["kind"];

export interface DstPlannedStep<M extends DstMessage> {
  readonly step: number;
  readonly actor: string;
  readonly node: string;
  readonly message: M;
  readonly retry: boolean;
  /** Milliseconds after the start of the run. */
  readonly atMs: number;
  readonly fault?: DstFault | undefined;
}

/** Everything a run depends on: replaying a plan gives the same trace. */
export interface DstPlan<M extends DstMessage> {
  readonly seed: number;
  readonly steps: ReadonlyArray<DstPlannedStep<M>>;
  /** When set, `context.generate` reads these draws instead of the seed's, and reads 0 past their end. */
  readonly choices?: DstChoices | undefined;
}

/** The draws of each delivery that called `context.generate`, keyed `step:attempt:copy`. */
export type DstChoices = Readonly<Record<string, ReadonlyArray<number>>>;

export interface DstNode<Memory> {
  readonly name: string;
  /** Kept across a crash. */
  readonly storage: DoStorage;
  /** Lost in a crash, then rebuilt by the suite's `boot`. */
  readonly memory: Memory;
}

/** How a delivery ended for its sender. Only `ok` carries the handler's answer. */
export type DstReply<M extends DstMessage, Reply> = {
  readonly step: number;
  readonly actor: string;
  readonly message: M;
  readonly attempt: number;
  readonly atMs: number;
} & ({ readonly status: "ok"; readonly value: Reply } | { readonly status: "timeout" | "crashed" });

/** What an invariant reads. */
export interface DstWorld<M extends DstMessage, Memory, Reply> {
  readonly nowMs: number;
  readonly node: (name?: string) => DstNode<Memory>;
  readonly replies: ReadonlyArray<DstReply<M, Reply>>;
}

export interface DstContext<Memory> extends DstNode<Memory> {
  /** The same number on every copy and retry of one delivery: an idempotency key. */
  readonly step: number;
  readonly actor: string;
  /** 1 for the first delivery, then one more for each retry. */
  readonly attempt: number;
  /** This node's clock, skew included. */
  readonly now: () => number;
  readonly random: DstRandom;
  /**
   * Draws a value whose choices are recorded with the run, replayed with its plan and shrunk towards 0.
   * Use it for what a counterexample should make small, such as a model's tool calls.
   */
  readonly generate: <A>(arbitrary: DstArbitrary<A>) => A;
  /** Another node, read and written directly: no fault sits between the two. */
  readonly peer: (name: string) => DstNode<Memory>;
}

/**
 * What a handler may `yield`: nothing (let others run), a number of milliseconds to sleep, or a promise
 * to wait for (`runDstAsync` only; read its value with `yield* dstAwait(promise)`).
 */
export type DstSuspend = void | number | PromiseLike<unknown>;

/** `true` holds. Anything else is a violation, and a string says why. */
export type DstCheck<M extends DstMessage, Memory, Reply> = (world: DstWorld<M, Memory, Reply>) => boolean | string;

export interface DstSuite<M extends DstMessage, Memory = undefined, Reply = unknown> {
  readonly name: string;
  /** The workload for one seed. Draw every random choice from `random`. */
  readonly generate: (random: DstRandom) => ReadonlyArray<DstCommand<M>>;
  /** Builds a node's memory, on first use and after each crash. */
  readonly boot: (node: string, storage: DoStorage) => Memory;
  /**
   * Handles one delivery. Writes between two yields are atomic, as they are between two awaits in a
   * Durable Object; at each yield other deliveries run and a crash may land. Return a refusal: a throw
   * fails the run.
   */
  readonly handle: (context: DstContext<Memory>, message: M) => Generator<DstSuspend, Reply, unknown>;
  /** Checked after every slice of every handler. */
  readonly invariants: Readonly<Record<string, DstCheck<M, Memory, Reply>>>;
  /** Checked once, when nothing is left to run. */
  readonly settled?: Readonly<Record<string, DstCheck<M, Memory, Reply>>> | undefined;
  /** A node's durable storage, built anew for each run (default `makeMemoryDoStorage`). */
  readonly storage?: ((node: string) => DoStorage) | undefined;
  /** Default: every kind, on a quarter of the steps. */
  readonly faults?: { readonly kinds?: ReadonlyArray<DstFaultKind> | undefined; readonly rate?: number | undefined } | undefined;
  /**
   * A step limit the suite means to reach, for a workload that never rests. A run that reaches it is
   * `bounded`, not a violation. Without it, a run still going after 20,000 slices violates `quiesces`.
   */
  readonly maxSlices?: number | undefined;
  /** Called when virtual time moves; pass `HeraTest.setClockSync` to move the Durable Object harness with it. */
  readonly onClock?: ((nowMs: number) => void) | undefined;
}

export interface DstTraceEvent {
  readonly atMs: number;
  readonly kind: "start" | "yield" | "reply" | "timeout" | "crash" | "killed" | "clock-skew" | "violation";
  readonly step: number;
  readonly actor: string;
  readonly node: string;
  readonly op: string;
  readonly attempt: number;
  /** 1 on the second copy of a duplicated delivery. */
  readonly copy: number;
}

export interface DstViolation {
  readonly invariant: string;
  readonly detail: string;
}

export interface DstRun {
  readonly trace: ReadonlyArray<DstTraceEvent>;
  readonly violation?: DstViolation | undefined;
  /** The run stopped at the suite's `maxSlices` with work left, so `settled` was not checked. */
  readonly bounded?: true | undefined;
  /** Present when a handler called `context.generate`. */
  readonly choices?: DstChoices | undefined;
}
