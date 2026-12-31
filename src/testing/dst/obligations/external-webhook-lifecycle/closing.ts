import type { DstSuspend } from "../../types.js";
import type { LifecycleMessageOf } from "./model.js";
import { type LifecycleObject, readMirror, writeMirror } from "./object.js";

const MAX_ATTEMPTS = 4;

/** A run's durable record. `entity` is `null` when nothing was open to work on. */
export interface RunRecord {
  readonly entity: string | null;
  /** The object's own clock: for a person to read, never to compare with an external stamp. */
  readonly startedAtMs: number;
  readonly finished: boolean;
}

export const RUNS = "run:";

/** Takes the oldest open entity for the run. The claim is a row state, so it outlives this invocation. */
function start({ rows, storage, tracker, move }: LifecycleObject, run: string): RunRecord {
  const entity = rows.ids().find((id) => rows.read(id)?.state === "open" && readMirror(storage, id) !== undefined) ?? null;
  if (entity !== null) move(entity, { from: "open", to: "claimed", run });
  const record: RunRecord = { entity, startedAtMs: tracker.doNow(), finished: entity === null };
  storage.put(`${RUNS}${run}`, record);
  return record;
}

/** Ends the run's hold: settled if the third party shows the entity closed, else open for the next run. */
function release({ storage, move, bugs }: LifecycleObject, id: string, run: string, from: "claimed" | "closing"): void {
  const to = readMirror(storage, id)?.state === "completed" ? "settled" : "open";
  move(id, { from, to, heldBy: bugs.ignoresHolder ? undefined : run, run: null });
}

/**
 * Closes the entity outside. An answer that is not `ok` does not say whether the change was applied, so it is
 * sent again: a repeat of an applied one changes nothing and answers with the entity. What the object believes
 * comes from the mirror alone, so a close by someone else in the meantime counts as well. Whether the run still
 * holds the entity is asked in the slice that sends.
 */
function* closeOutside(object: LifecycleObject, id: string, run: string): Generator<DstSuspend, void, unknown> {
  const { rows, storage, tracker, audit, bugs, learn } = object;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    yield;
    const row = rows.read(id);
    const held = row?.state === "closing" && row.run === run;
    if (!held && !bugs.closesUnheld) return;
    if (bugs.wallClockWatermark) {
      const known = readMirror(storage, id)!;
      writeMirror(storage, id, { ...known, updatedAtMs: Math.max(known.updatedAtMs, tracker.doNow()) });
    }
    audit.sent({ entity: id, run, held });
    const answer = tracker.mutate(`close:${run}`, id, { state: "completed" });
    yield;
    if (answer.status === "ok") {
      learn(answer.entity);
      return;
    }
    if (readMirror(storage, id)?.state === "completed") return;
  }
}

/**
 * A run over the oldest open entity. The agent works while the object handles other deliveries, and the part
 * after it is another invocation, which knows only what is in storage. A second copy of the delivery runs the
 * same part, so every move names the run: once the entity is given back, another run may hold it.
 */
export function* resolve(object: LifecycleObject, { run, outcome, agentMs }: LifecycleMessageOf<"resolve">): Generator<DstSuspend, string, unknown> {
  const { storage, bugs, move } = object;
  const { entity } = storage.get<RunRecord>(`${RUNS}${run}`) ?? start(object, run);
  if (entity === null) return "nothing-open";
  yield agentMs;
  const finish = (): void => {
    storage.put(`${RUNS}${run}`, { ...storage.get<RunRecord>(`${RUNS}${run}`)!, finished: true } satisfies RunRecord);
  };
  if (outcome !== "done") {
    if (bugs.settlesFailedRun) move(entity, { from: "claimed", to: "settled", heldBy: run, run: null });
    else if (!bugs.keepsFailedClaim) release(object, entity, run, "claimed");
    finish();
    return outcome;
  }
  move(entity, { from: "claimed", to: "closing", heldBy: run, run });
  yield* closeOutside(object, entity, run);
  release(object, entity, run, "closing");
  finish();
  return outcome;
}
