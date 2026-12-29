import type { DoStorage } from "../../storage.js";
import { type ErrandRecord, type ErrandState, STATE_RANK } from "./model.js";

/** The workflow's durable step results, one record per errand. */
export interface WorkflowStore {
  readonly load: (errand: string) => ErrandRecord | undefined;
  readonly create: (errand: string, amount: number) => ErrandRecord;
  /** Moves forward only: a copy that is behind cannot undo a step another copy finished. */
  readonly advance: (errand: string, state: ErrandState, patch?: Partial<ErrandRecord>) => ErrandRecord;
  readonly confirmed: (errand: string) => boolean;
  readonly confirm: (errand: string) => void;
}

export function makeWorkflowStore(storage: DoStorage): WorkflowStore {
  const load = (errand: string): ErrandRecord | undefined => storage.get<ErrandRecord>(`wf:${errand}`);
  return {
    load,
    create: (errand, amount) => load(errand) ?? (storage.put(`wf:${errand}`, { state: "new", amount }), load(errand)!),
    advance: (errand, state, patch = {}) => {
      const current = load(errand)!;
      const key = current.key ?? patch.key;
      const heldAtMs = current.heldAtMs ?? patch.heldAtMs;
      const next: ErrandRecord = { ...current, key, heldAtMs, state: STATE_RANK[state] > STATE_RANK[current.state] ? state : current.state };
      storage.put(`wf:${errand}`, next);
      return next;
    },
    confirmed: (errand) => storage.get<boolean>(`evt:${errand}`) === true,
    confirm: (errand) => storage.put(`evt:${errand}`, true),
  };
}

export interface Charge {
  readonly errand: string;
  readonly amount: number;
}

/** The rail: charges and refunds it applied. A keyed call for a key it already holds is answered, not applied again. */
export interface Rail {
  readonly charge: (key: string, errand: string, amount: number) => void;
  readonly refund: (key: string | undefined, errand: string) => void;
  readonly charges: () => ReadonlyArray<Charge>;
  readonly refunds: () => ReadonlyArray<{ readonly errand: string }>;
}

export function makeRail(storage: DoStorage): Rail {
  return {
    charge: (key, errand, amount) => {
      if (storage.get(`chg:${key}`) === undefined) storage.put(`chg:${key}`, { errand, amount } satisfies Charge);
    },
    refund: (key, errand) => {
      const id = key ?? String(storage.list("ref:").length).padStart(6, "0");
      if (storage.get(`ref:${id}`) === undefined) storage.put(`ref:${id}`, { errand });
    },
    charges: () => storage.list<Charge>("chg:").map(([, charge]) => charge),
    refunds: () => storage.list<{ errand: string }>("ref:").map(([, refund]) => refund),
  };
}
