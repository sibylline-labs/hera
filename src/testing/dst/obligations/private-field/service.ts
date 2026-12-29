import { type Cell, cellOf, type Dataset, type JoinedRow, PRIVATE_FIELDS, type Page, PUBLIC_FIELDS, type Query, type QueryResponse } from "./model.js";

/** Which query surfaces read a caller-unreadable field. A surface that does is a leak. */
export interface LeakSurfaces {
  /** The join may match on private values. */
  readonly join: boolean;
  /** The filter may test a private field. */
  readonly filter: boolean;
  /** The sort may order by a private field. */
  readonly sort: boolean;
  /** The pagination cursor carries a private value. */
  readonly cursor: boolean;
}

export const NO_LEAKS: LeakSurfaces = { join: false, filter: false, sort: false, cursor: false };
export const ALL_LEAKS: LeakSurfaces = { join: true, filter: true, sort: true, cursor: true };

export type QueryService = (data: Dataset, query: Query) => QueryResponse;

const compare = (a: Cell, b: Cell): number => (a < b ? -1 : a > b ? 1 : 0);

const matches = (value: Cell, filter: NonNullable<Query["filter"]>): boolean =>
  filter.cmp === "eq" ? value === filter.value : filter.cmp === "lt" ? value < filter.value : value >= filter.value;

const publicRow = (row: JoinedRow) => Object.fromEntries(PUBLIC_FIELDS.map((field) => [field, cellOf(row, field)]));

const refusal = (reason: string): QueryResponse => ({ status: "refused", reason });

/**
 * The query path of a service that holds private fields. A surface in `leaks` reads them as the data
 * layer does when it checks access after it has already filtered, sorted or joined; a surface left out
 * sees the caller's view only and refuses a request that names a private field. Rows returned never carry
 * a private field, whatever the leaks: the leak is in what the query does with them.
 */
export function makeQueryService(leaks: LeakSurfaces): QueryService {
  return (data, query) => {
    const { filter, sort } = query;
    if (!leaks.join && query.joinOn === "note") return refusal("join-unreadable");
    if (!leaks.filter && filter !== undefined && PRIVATE_FIELDS.has(filter.field)) return refusal("filter-unreadable");
    if (!leaks.sort && PRIVATE_FIELDS.has(sort.field)) return refusal("sort-unreadable");

    const joined = data.orders.flatMap((o) =>
      data.users.filter((u) => (query.joinOn === "owner" ? u.id === o.userId : u.secret === o.internalNote)).map((u) => ({ o, u })),
    );
    const kept = filter === undefined ? joined : joined.filter((row) => matches(cellOf(row, filter.field), filter));
    const sign = sort.dir === "asc" ? 1 : -1;
    const ordered = [...kept].sort(
      (a, b) => sign * compare(cellOf(a, sort.field), cellOf(b, sort.field)) || compare(a.o.id, b.o.id) || compare(a.u.id, b.u.id),
    );

    const cursorOf = (row: JoinedRow): string =>
      [cellOf(row, sort.field), row.o.id, row.u.id, ...(leaks.cursor ? [row.u.secret] : [])].join("|");
    const resume = (cursor: string): number => {
      const [, orderId, userId] = cursor.split("|");
      return ordered.findIndex((row) => String(row.o.id) === orderId && String(row.u.id) === userId) + 1;
    };
    const pages: Array<Page> = [];
    let cursor: string | null = null as string | null;
    for (let page = 0; page < query.pages; page += 1) {
      const start: number = cursor === null ? 0 : resume(cursor);
      const rows = ordered.slice(start, start + query.pageSize);
      const last = rows[rows.length - 1];
      if (last === undefined) break;
      cursor = start + rows.length >= ordered.length ? null : cursorOf(last);
      pages.push({ rows: rows.map(publicRow), next: cursor });
      if (cursor === null) break;
    }
    return { status: "ok", pages };
  };
}
