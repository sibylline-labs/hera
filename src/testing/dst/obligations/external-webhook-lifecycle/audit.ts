import type { DoStorage } from "../../storage.js";
import type { EntityState } from "./lifecycle.js";

/** An item put into an entity, with the entity's state at that moment. */
export interface Filing {
  readonly item: string;
  readonly entity: string;
  readonly state: EntityState;
}

/** A change a run sent to the third party, with whether the run held the entity at that moment. */
export interface Sending {
  readonly entity: string;
  readonly run: string;
  readonly held: boolean;
}

/** A new entity, with those the object could have used instead. */
export interface Minting {
  readonly entity: string;
  readonly passedOver: ReadonlyArray<string>;
}

/**
 * What the handlers did, kept on a node of its own, so a later write to the object cannot hide what happened.
 * The invariants read it. No handler decides anything by it.
 */
export interface Audit {
  readonly filed: (filing: Filing) => void;
  readonly sent: (sending: Sending) => void;
  readonly minted: (minting: Minting) => void;
  readonly opened: (id: string, atMs: number) => void;
  readonly settled: (id: string) => void;
  readonly filings: () => ReadonlyArray<Filing>;
  readonly sendings: () => ReadonlyArray<Sending>;
  readonly mintings: () => ReadonlyArray<Minting>;
  /** When the entity last became open inside the object. */
  readonly openedAtMs: (id: string) => number | undefined;
  readonly everSettled: () => ReadonlyArray<string>;
}

const SETTLED = "settled:";

export function makeAudit(storage: DoStorage): Audit {
  const append = (prefix: string, entry: Filing | Sending): void => storage.put(`${prefix}${String(storage.list(prefix).length).padStart(6, "0")}`, entry);
  return {
    filed: (filing) => append("filed:", filing),
    sent: (sending) => append("sent:", sending),
    minted: (minting) => storage.put(`minted:${minting.entity}`, minting),
    opened: (id, atMs) => storage.put(`opened:${id}`, atMs),
    settled: (id) => storage.put(`${SETTLED}${id}`, true),
    filings: () => storage.list<Filing>("filed:").map(([, filing]) => filing),
    sendings: () => storage.list<Sending>("sent:").map(([, sending]) => sending),
    mintings: () => storage.list<Minting>("minted:").map(([, minting]) => minting),
    openedAtMs: (id) => storage.get<number>(`opened:${id}`),
    everSettled: () => storage.list(SETTLED).map(([key]) => key.slice(SETTLED.length)),
  };
}
