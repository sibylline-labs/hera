import type { DstSuspend } from "../../types.js";
import type { LifecycleMessageOf } from "./model.js";
import { type LifecycleObject, readMirror } from "./object.js";

const itemKey = (item: string): string => `item:${item}`;

/** Makes every entity the object has a row for and the third party has not heard of: one is left by a crash. */
function createMissing({ rows, storage, tracker, learn }: LifecycleObject): void {
  for (const id of rows.ids()) {
    if (readMirror(storage, id) === undefined) learn(tracker.create({ id, state: "open", title: id }));
  }
}

/** The entities the third party shows open, oldest first, one page at a time. */
function* lookUp({ tracker, bugs }: LifecycleObject): Generator<DstSuspend, ReadonlyArray<string>, unknown> {
  const found: Array<string> = [];
  let after: string | undefined;
  do {
    yield;
    const page = tracker.list({ state: "open", first: 1, after });
    found.push(...page.entities.map(({ id }) => id));
    after = page.next;
  } while (after !== undefined && !bugs.firstPageOnly);
  yield;
  return found;
}

/** Entities open on both sides since before `sinceMs`: a lookup begun then has no reason to miss one. */
function usableSince({ rows, tracker, audit }: LifecycleObject, sinceMs: number): ReadonlyArray<string> {
  return rows.ids().filter((id) => {
    const outside = tracker.get(id);
    return rows.read(id)?.state === "open" && audit.openedAtMs(id)! < sinceMs && outside?.state === "open" && outside.updatedAtMs < sinceMs;
  });
}

function mint(object: LifecycleObject, sinceMs: number): string {
  const { rows, audit, now } = object;
  const passedOver = usableSince(object, sinceMs);
  const id = `e${String(rows.ids().length + 1).padStart(3, "0")}`;
  rows.insert(id);
  audit.opened(id, now());
  audit.minted({ entity: id, passedOver });
  return id;
}

/**
 * Files an item into an open entity, or into a new one. The lookup lets other deliveries run, so the row
 * decides, in the slice that files: what the third party showed open may be held by a run by now.
 */
export function* submit(object: LifecycleObject, { item }: LifecycleMessageOf<"submit">): Generator<DstSuspend, string, unknown> {
  const { rows, storage, audit, bugs } = object;
  const sinceMs = object.now();
  const isNew = (): boolean => storage.get(itemKey(item)) === undefined;
  const wasNew = isNew();
  const found = yield* lookUp(object);
  if (bugs.earlyItemCheck ? wasNew : isNew()) {
    const usable = (id: string): boolean => {
      const state = rows.read(id)?.state;
      return state === "open" || (bugs.adoptsClaimed && state === "claimed");
    };
    const entity = found.find(usable) ?? mint(object, sinceMs);
    storage.put(itemKey(item), entity);
    audit.filed({ item, entity, state: rows.read(entity)!.state });
  }
  yield;
  createMissing(object);
  return "filed";
}
