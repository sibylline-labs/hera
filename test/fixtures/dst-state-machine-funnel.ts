import * as Effect from "effect/Effect";
import { Hera, HeraStateMachine } from "../../src/index";
import { type DoStorage, makeSqlDoStorage } from "../../src/testing/dst/index";
import { ENTITY_LIFECYCLE, type EntityRow, type LifecycleFunnel } from "../../src/testing/dst/obligations/external-webhook-lifecycle/index";
import { makeTestDurableObjectState } from "../../src/testing/durable-object/index";

class Entities extends Hera.KeyedDurableObject.configure({
  service: "entities",
  migrations: [{ version: 1, name: "001_entities", sql: ["CREATE TABLE entities (id TEXT PRIMARY KEY, state TEXT NOT NULL, run TEXT)"] }],
}) {}

const MACHINE = HeraStateMachine.define(ENTITY_LIFECYCLE);

/**
 * The suite's lifecycle rows in a real Durable Object's SQLite, moved by the real `HeraStateMachine`. The
 * object and the `DoStorage` beside it share one database, as they do in production.
 */
export function makeStateMachineFunnel(): { readonly storage: () => DoStorage; readonly funnel: (storage: DoStorage) => LifecycleFunnel } {
  const objects = new WeakMap<DoStorage, Entities>();
  return {
    storage: () => {
      const { state } = makeTestDurableObjectState({ idName: "entities" });
      const storage = makeSqlDoStorage(state.storage);
      objects.set(storage, new Entities(state, {}, { deliverOutboxBatch: () => undefined }));
      return storage;
    },
    funnel: (storage) => {
      const { db } = objects.get(storage)!;
      const rows = (sql: string, ...params: ReadonlyArray<string>) => Effect.runSync(db.transactSync((tx) => tx.query(sql, params)));
      return {
        insert: (id) => Effect.runSync(db.transactSync((tx) => MACHINE.insert(tx, { id, state: "open", run: null }))),
        move: (id, { from, to, heldBy, run }) => {
          // The edge is one of the declared pairs; `transition` checks it again when it runs.
          const edge = { from: [from], to, set: { run } } as { readonly from: readonly ["claimed"]; readonly to: "open"; readonly set: { readonly run: string | null } };
          const held = heldBy === undefined ? edge : { ...edge, where: "run = ?" as const, params: [heldBy] };
          return Effect.runSync(db.transactSync((tx) => MACHINE.transition(tx, id, held))).matched;
        },
        read: (id) => rows("SELECT state, run FROM entities WHERE id = ?", id)[0] as EntityRow | undefined,
        ids: () => rows("SELECT id FROM entities ORDER BY id").map((row) => String(row["id"])),
      };
    },
  };
}
