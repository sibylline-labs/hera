import type { DoStorage } from "../../storage.js";
import { type ExternalEntity, type ExternalEntityTwin, makeExternalEntityTwin } from "../../twins/external-entity.js";
import type { DstContext } from "../../types.js";
import { type Audit, makeAudit } from "./audit.js";
import type { LifecycleFunnel, LifecycleMove } from "./lifecycle.js";
import type { ExternalWebhookLifecycleMessage, LifecycleBugs, LifecycleEnv } from "./model.js";

/** What the object last learned about an entity from the third party. `updatedAtMs` is the watermark. */
export type Mirror = Pick<ExternalEntity, "state" | "updatedAtMs">;

const mirrorKey = (id: string): string => `mirror:${id}`;
export const readMirror = (storage: DoStorage, id: string): Mirror | undefined => storage.get<Mirror>(mirrorKey(id));
export const writeMirror = (storage: DoStorage, id: string, mirror: Mirror): void => storage.put(mirrorKey(id), mirror);

/** The Durable Object as one delivery sees it. */
export interface LifecycleObject {
  readonly storage: DoStorage;
  readonly rows: LifecycleFunnel;
  readonly tracker: ExternalEntityTwin;
  readonly audit: Audit;
  readonly bugs: LifecycleBugs;
  readonly now: () => number;
  /** A move through the funnel, noted for the invariants. */
  readonly move: (id: string, move: LifecycleMove) => boolean;
  /**
   * Takes in what the third party said, whether by webhook, reply or read-back. Only a newer stamp counts, so
   * the order they come in does not matter. An entity closed outside settles, unless a run holds it: the run
   * reads the mirror when it ends.
   */
  readonly learn: (entity: Pick<ExternalEntity, "id" | "state" | "updatedAtMs">) => void;
}

export function openObject(context: DstContext<undefined>, env: LifecycleEnv, { tracker: draw }: ExternalWebhookLifecycleMessage): LifecycleObject {
  const { storage } = context;
  const rows = env.funnel(storage);
  const audit = makeAudit(context.peer("audit").storage);
  const move = (id: string, step: LifecycleMove): boolean => {
    const moved = rows.move(id, step);
    if (moved && step.to === "settled") audit.settled(id);
    if (moved && step.to === "open") audit.opened(id, env.now());
    return moved;
  };
  return {
    storage,
    rows,
    tracker: makeExternalEntityTwin({ storage: context.peer("tracker").storage, now: env.now, ...draw }),
    audit,
    bugs: env.bugs,
    now: env.now,
    move,
    learn: ({ id, state, updatedAtMs }) => {
      const known = readMirror(storage, id);
      if (known !== undefined && updatedAtMs <= known.updatedAtMs) return;
      writeMirror(storage, id, { state, updatedAtMs });
      if (state === "completed") move(id, { from: "open", to: "settled", run: null });
    },
  };
}
