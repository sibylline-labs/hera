/** A user row. `secret` is unreadable by the caller. */
export interface UserRow {
  readonly id: number;
  readonly name: string;
  readonly tier: number;
  readonly score: number;
  readonly secret: number;
}

/** An order row. `internalNote` is unreadable by the caller. */
export interface OrderRow {
  readonly id: number;
  readonly userId: number;
  readonly total: number;
  readonly internalNote: number;
}

export interface Dataset {
  readonly users: ReadonlyArray<UserRow>;
  readonly orders: ReadonlyArray<OrderRow>;
}

/** Every field a caller can name in a filter, a sort key or a join. */
export const FIELDS = ["o.id", "o.userId", "o.total", "o.internalNote", "u.id", "u.name", "u.tier", "u.score", "u.secret"] as const;
export type Field = (typeof FIELDS)[number];

/** Fields a caller may never read, filter on, sort by or join through. */
export const PRIVATE_FIELDS: ReadonlySet<Field> = new Set<Field>(["o.internalNote", "u.secret"]);

/** The fields a caller may read: the shape of every returned row. */
export const PUBLIC_FIELDS = FIELDS.filter((field) => !PRIVATE_FIELDS.has(field));

export type Cell = number | string;

export interface JoinedRow {
  readonly o: OrderRow;
  readonly u: UserRow;
}

export const cellOf = (row: JoinedRow, field: Field): Cell =>
  field.startsWith("o.") ? row.o[field.slice(2) as keyof OrderRow] : row.u[field.slice(2) as keyof UserRow];

/**
 * `owner` joins an order to its user by `o.userId = u.id`. `note` joins by `o.internalNote = u.secret`,
 * which only a caller who can read both private fields may do.
 */
export type JoinOn = "owner" | "note";

export interface Query {
  readonly joinOn: JoinOn;
  readonly filter?: { readonly field: Field; readonly cmp: "eq" | "lt" | "ge"; readonly value: Cell } | undefined;
  readonly sort: { readonly field: Field; readonly dir: "asc" | "desc" };
  readonly pageSize: number;
  /** Pages the caller follows by cursor before it stops. */
  readonly pages: number;
}

export type PublicRow = Readonly<Record<string, Cell>>;

export interface Page {
  readonly rows: ReadonlyArray<PublicRow>;
  readonly next: string | null;
}

export type QueryResponse =
  | { readonly status: "ok"; readonly pages: ReadonlyArray<Page> }
  | { readonly status: "refused"; readonly reason: string };
