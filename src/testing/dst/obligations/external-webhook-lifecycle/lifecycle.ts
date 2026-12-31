import type { DoStorage } from "../../storage.js";

/**
 * The entity's lifecycle inside the object, in the shape `HeraStateMachine.define` takes. `claimed`: a run
 * holds it. `closing`: the run is done and its change is on its way to the third party.
 */
export const ENTITY_LIFECYCLE = {
  table: "entities",
  pk: "id",
  column: "state",
  states: ["open", "claimed", "closing", "settled"],
  initial: ["open"],
  terminal: ["settled"],
  transitions: {
    open: ["claimed", "settled"],
    claimed: ["closing", "open", "settled"],
    closing: ["settled", "open"],
  },
} as const;

type Transitions = typeof ENTITY_LIFECYCLE.transitions;
export type EntityState = (typeof ENTITY_LIFECYCLE.states)[number];

/** One declared edge. */
export type LifecycleEdge = {
  readonly [From in keyof Transitions]: { readonly from: From; readonly to: Transitions[From][number] };
}[keyof Transitions];

export interface EntityRow {
  readonly state: EntityState;
  /** The run that holds the entity, while one does. */
  readonly run: string | null;
}

export type LifecycleMove = LifecycleEdge & {
  /** Move only while this run holds the entity. */
  readonly heldBy?: string | undefined;
  /** The holder after the move. */
  readonly run: string | null;
};

/** The only writes a lifecycle row takes. */
export interface LifecycleFunnel {
  readonly insert: (id: string) => void;
  /** Compare-and-set: `false`, and nothing written, when the row has left `from` or another run holds it. */
  readonly move: (id: string, move: LifecycleMove) => boolean;
  readonly read: (id: string) => EntityRow | undefined;
  /** Oldest first. */
  readonly ids: () => ReadonlyArray<string>;
}

const ROWS = "row:";
export const rowKey = (id: string): string => `${ROWS}${id}`;

/** The funnel over plain `DoStorage`, for a suite that has to run in a browser. */
export function makeLifecycleFunnel(storage: DoStorage): LifecycleFunnel {
  const read = (id: string): EntityRow | undefined => storage.get<EntityRow>(rowKey(id));
  return {
    insert: (id) => storage.put(rowKey(id), { state: "open", run: null } satisfies EntityRow),
    move: (id, { from, to, heldBy, run }) => {
      const row = read(id);
      if (row?.state !== from || (heldBy !== undefined && row.run !== heldBy)) return false;
      storage.put(rowKey(id), { state: to, run } satisfies EntityRow);
      return true;
    },
    read,
    ids: () => storage.list(ROWS).map(([key]) => key.slice(ROWS.length)),
  };
}
