/** One draw: an integer from 0 to `max`, both ends included. 0 is what a shrunk counterexample prefers. */
export type DstChoose = (max: number) => number;

/** A value built from draws, so it can be recorded, replayed and shrunk. */
export type DstArbitrary<A> = (choose: DstChoose) => A;

type Values<T> = { readonly [K in keyof T]: T[K] extends DstArbitrary<infer A> ? A : never };

function element<A>(items: ReadonlyArray<A>): DstArbitrary<A> {
  if (items.length === 0) throw new Error("DstArb needs a list that is not empty");
  return (choose) => items[choose(items.length - 1)]!;
}

/** The arbitraries of `context.generate`. Put the simplest option first: shrinking moves towards it. */
export const DstArb = {
  int:
    (min: number, max: number): DstArbitrary<number> =>
    (choose) =>
      min + choose(max - min),
  boolean: ((choose) => choose(1) === 1) as DstArbitrary<boolean>,
  element,
  oneOf: <A>(...options: ReadonlyArray<DstArbitrary<A>>): DstArbitrary<A> => {
    const pick = element(options);
    return (choose) => pick(choose)(choose);
  },
  /** Up to `maxLength` items. One draw before each item says whether there is one. */
  array:
    <A>(item: DstArbitrary<A>, { maxLength }: { readonly maxLength: number }): DstArbitrary<Array<A>> =>
    (choose) => {
      const out: Array<A> = [];
      while (out.length < maxLength && choose(1) === 1) out.push(item(choose));
      return out;
    },
  record:
    <T extends Readonly<Record<string, DstArbitrary<unknown>>>>(fields: T): DstArbitrary<Values<T>> =>
    (choose) =>
      Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field(choose)])) as Values<T>,
  map:
    <A, B>(source: DstArbitrary<A>, f: (value: A) => B): DstArbitrary<B> =>
    (choose) =>
      f(source(choose)),
} as const;
