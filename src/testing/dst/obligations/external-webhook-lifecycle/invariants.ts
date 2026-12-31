import { type ExternalEntityTwin, makeExternalEntityTwin } from "../../twins/external-entity.js";
import type { DstCheck, DstWorld } from "../../types.js";
import { makeAudit } from "./audit.js";
import { RUNS, type RunRecord } from "./closing.js";
import type { ExternalWebhookLifecycleMessage, LifecycleEnv } from "./model.js";
import { readMirror } from "./object.js";

type World = DstWorld<ExternalWebhookLifecycleMessage, undefined, string>;
type Check = DstCheck<ExternalWebhookLifecycleMessage, undefined, string>;
type Checks = Readonly<Record<string, Check>>;

/** The third party's own record, to compare with. Reading it draws no fault, so the seed does not matter. */
const trackerOf = ({ node }: World, env: LifecycleEnv): ExternalEntityTwin =>
  makeExternalEntityTwin({ storage: node("tracker").storage, seed: 0, now: env.now });

export const checks = (env: LifecycleEnv): Checks => ({
  /** A watermark is a stamp the third party gave that entity, never a time the object made up. */
  "watermark-is-external": (world) => {
    const { storage } = world.node();
    const tracker = trackerOf(world, env);
    for (const id of env.funnel(storage).ids()) {
      const mirror = readMirror(storage, id);
      if (mirror !== undefined && !tracker.history(id).some(({ updatedAtMs }) => updatedAtMs === mirror.updatedAtMs)) return `entity ${id} has watermark ${mirror.updatedAtMs}, which the third party never sent`;
    }
    return true;
  },
  /** Nothing is filed into an entity a run holds, or one that is closing or settled. */
  "no-filing-after-leaving-open": ({ node }) => {
    const late = makeAudit(node("audit").storage).filings().find(({ state }) => state !== "open");
    return late === undefined || `item ${late.item} was filed into ${late.entity} while it was ${late.state}`;
  },
  /** An item is in one entity, however often its delivery comes. */
  "each-item-filed-once": ({ node }) => {
    const items = makeAudit(node("audit").storage).filings().map(({ item }) => item);
    const twice = items.find((item, index) => items.indexOf(item) !== index);
    return twice === undefined || `item ${twice} was filed twice`;
  },
  /** An entity settles because the third party closed it, never because a run gave up: a failed run is recoverable. */
  "settles-only-when-closed-outside": (world) => {
    const tracker = trackerOf(world, env);
    const lost = makeAudit(world.node("audit").storage).everSettled().find((id) => !tracker.history(id).some(({ state }) => state === "completed"));
    return lost === undefined || `entity ${lost} settled and was never closed outside`;
  },
  /** Only the run that holds an entity sends its close. */
  "only-the-holder-closes": ({ node }) => {
    const stray = makeAudit(node("audit").storage).sendings().find(({ held }) => !held);
    return stray === undefined || `run ${stray.run} closed ${stray.entity}, which it no longer held`;
  },
  /** From its claim to its end, a run holds its entity: no other run, webhook or late copy takes it away. */
  "a-run-keeps-its-entity": ({ node }) => {
    const { storage } = node();
    const rows = env.funnel(storage);
    for (const [key, { entity, finished }] of storage.list<RunRecord>(RUNS)) {
      if (!finished && entity !== null && `${RUNS}${rows.read(entity)?.run}` !== key) return `${key} is not over and entity ${entity} is held by ${rows.read(entity)?.run ?? "nobody"}`;
    }
    return true;
  },
  /** Settled is the end, whatever arrives later. */
  "settled-stays-settled": ({ node }) => {
    const rows = env.funnel(node().storage);
    const revived = makeAudit(node("audit").storage).everSettled().find((id) => rows.read(id)?.state !== "settled");
    return revived === undefined || `entity ${revived} settled and is ${rows.read(revived)?.state} again`;
  },
  /** No new entity is made while an older one could take the item. */
  "no-mint-past-an-open-entity": ({ node }) => {
    const wasteful = makeAudit(node("audit").storage).mintings().find(({ passedOver }) => passedOver.length > 0);
    return wasteful === undefined || `${wasteful.entity} was made while ${wasteful.passedOver.join(", ")} was open`;
  },
});

export const settledChecks = (env: LifecycleEnv): Checks => ({
  /** Each run has ended, whatever its outcome, and no entity is still held. */
  "runs-converge": ({ node }) => {
    const { storage } = node();
    const rows = env.funnel(storage);
    const held = rows.ids().find((id) => rows.read(id)?.run !== null);
    if (held !== undefined) return `entity ${held} is still ${rows.read(held)?.state} for run ${rows.read(held)?.run}`;
    const unfinished = storage.list<RunRecord>(RUNS).find(([, { finished }]) => !finished);
    return unfinished === undefined || `${unfinished[0]} never finished`;
  },
  /** Once every webhook is in, the object knows what the third party knows, and has nothing open that is closed there. */
  "mirror-converges": (world) => {
    const { storage } = world.node();
    const rows = env.funnel(storage);
    const tracker = trackerOf(world, env);
    for (const id of rows.ids()) {
      const mirror = readMirror(storage, id);
      const outside = tracker.get(id);
      if (mirror?.state !== outside?.state || mirror?.updatedAtMs !== outside?.updatedAtMs) return `entity ${id} is ${outside?.state} at ${outside?.updatedAtMs} outside and the object believes ${mirror?.state} at ${mirror?.updatedAtMs}`;
      if (rows.read(id)?.state === "open" && outside?.state !== "open") return `entity ${id} is open inside and ${outside?.state} outside`;
    }
    return true;
  },
});
