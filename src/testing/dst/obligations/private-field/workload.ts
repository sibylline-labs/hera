import type { DstRandom } from "../../prng.js";
import { type Cell, FIELDS, type Field, type OrderRow, type Query, type UserRow } from "./model.js";

/** A row as loaded: each private field has one value in each of the two worlds. */
export interface PairedUser extends Omit<UserRow, "secret"> {
  readonly secrets: readonly [number, number];
}
export interface PairedOrder extends Omit<OrderRow, "internalNote"> {
  readonly notes: readonly [number, number];
}

export type PrivateFieldMessage =
  /** Loads two datasets that agree on every public field and differ only in the private ones. */
  | { readonly op: "load"; readonly users: ReadonlyArray<PairedUser>; readonly orders: ReadonlyArray<PairedOrder> }
  | { readonly op: "query"; readonly query: Query };

const NAMES = ["ada", "bo", "cy", "di"] as const;
/** Small, so private values collide often and a join or a filter on them keeps rows. */
const SMALL = 9;

function load(random: DstRandom): PrivateFieldMessage {
  const pair = (): readonly [number, number] => [random.int(0, SMALL), random.int(0, SMALL)];
  const users = Array.from({ length: random.int(4, 8) }, (_, i): PairedUser => ({
    id: i + 1,
    name: random.pick(NAMES),
    tier: random.int(1, 3),
    score: random.int(0, SMALL),
    secrets: pair(),
  }));
  const orders = Array.from({ length: random.int(6, 12) }, (_, i): PairedOrder => ({
    id: i + 1,
    userId: random.int(1, users.length),
    total: random.int(0, SMALL),
    notes: pair(),
  }));
  return { op: "load", users, orders };
}

function valueFor(random: DstRandom, field: Field): Cell {
  return field === "u.name" ? random.pick(NAMES) : random.int(0, SMALL);
}

function query(random: DstRandom): PrivateFieldMessage {
  const filterField = random.pick(FIELDS);
  const sortField = random.pick(FIELDS);
  return {
    op: "query",
    query: {
      joinOn: random.chance(0.3) ? "note" : "owner",
      filter: random.chance(0.7) ? { field: filterField, cmp: random.pick(["eq", "lt", "ge"] as const), value: valueFor(random, filterField) } : undefined,
      sort: { field: sortField, dir: random.pick(["asc", "desc"] as const) },
      pageSize: random.int(1, 4),
      pages: random.int(1, 3),
    },
  };
}

/** One load, then 4 to 8 queries over randomized joins, filters, sort keys and cursors. */
export function privateFieldWorkload(random: DstRandom): ReadonlyArray<{ readonly actor: string; readonly message: PrivateFieldMessage }> {
  return [
    { actor: "loader", message: load(random) },
    ...Array.from({ length: random.int(4, 8) }, (_, i) => ({ actor: `caller-${i % 3}`, message: query(random) })),
  ];
}
