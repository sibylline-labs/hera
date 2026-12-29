import type { DstSuite } from "../../types.js";
import type { Dataset } from "./model.js";
import { ALL_LEAKS, type LeakSurfaces, makeQueryService, NO_LEAKS, type QueryService } from "./service.js";
import { type PrivateFieldMessage, privateFieldWorkload } from "./workload.js";

export type PrivateFieldMode = "vulnerable-post-filter" | "caller-projection";

export const MODE_LEAKS: Readonly<Record<PrivateFieldMode, LeakSurfaces>> = {
  "vulnerable-post-filter": ALL_LEAKS,
  "caller-projection": NO_LEAKS,
};

export interface PrivateFieldSuiteOptions {
  /** The service under test. Default: the fixture of `mode`. */
  readonly service?: QueryService | undefined;
  readonly mode: PrivateFieldMode;
}

const json = JSON.stringify;

/** Splits a paired load into the two worlds that agree on every public field. */
function worlds(message: Extract<PrivateFieldMessage, { op: "load" }>): readonly [Dataset, Dataset] {
  const world = (side: 0 | 1): Dataset => ({
    users: message.users.map(({ secrets, ...user }) => ({ ...user, secret: secrets[side] })),
    orders: message.orders.map(({ notes, ...order }) => ({ ...order, internalNote: notes[side] })),
  });
  return [world(0), world(1)];
}

/**
 * The differential pair fuzzer. One load puts the same public rows into two worlds that differ only in
 * private fields; every query then runs against both, through the service under test, and the two
 * responses must be bit-identical. A response that differs means the query read a private field: the
 * caller learned something about it from a join, a filter, an order or a cursor.
 */
export function privateFieldSuite(options: PrivateFieldSuiteOptions): DstSuite<PrivateFieldMessage, undefined, string> {
  const serve = options.service ?? makeQueryService(MODE_LEAKS[options.mode]);
  return {
    name: `private-field-non-interference/${options.mode}`,
    generate: (random) => privateFieldWorkload(random),
    boot: () => undefined,
    *handle({ storage, step, attempt }, message) {
      // The query path awaits the data layer.
      yield;
      if (message.op === "load") {
        const [left, right] = worlds(message);
        storage.put("world:0", left);
        storage.put("world:1", right);
        return "loaded";
      }
      const left = storage.get<Dataset>("world:0");
      const right = storage.get<Dataset>("world:1");
      if (left === undefined || right === undefined) return "not-loaded";
      const seen = serve(left, message.query);
      if (json(seen) !== json(serve(right, message.query))) {
        const { joinOn, filter, sort } = message.query;
        storage.put(`diverged:${step}:${attempt}`, `join ${joinOn}, filter ${filter === undefined ? "none" : filter.field}, sort ${sort.field}`);
      }
      return json(seen);
    },
    invariants: {
      "response-independent-of-private-fields": ({ node }) => {
        const [first] = node().storage.list<string>("diverged:");
        return first === undefined || `a response changed with private fields alone (${first[1]})`;
      },
    },
  };
}
