import { hostilePayload } from "../../obligations/custody/hostile-html.js";
import { makeTwinDraws, type Money } from "../shared.js";
import type { CatalogItem, MerchantCheckoutTwinOptions, MerchantOrder, OrderLine } from "./types.js";

export interface StoreLine extends CatalogItem {
  readonly id: string;
  readonly quantity: number;
}

export interface StoreCart {
  readonly id: string;
  readonly lines: ReadonlyArray<StoreLine>;
  /** Titles of lines the store could not fill in full. */
  readonly soldOut: ReadonlyArray<string>;
}

interface CheckoutRow extends StoreCart {
  /** How many times the total has been shown. */
  readonly shown: number;
  readonly buyerKnown: boolean;
  readonly order?: { readonly orderId: string; readonly total: Money } | undefined;
}

/** A checkout as the merchant shows it at one moment. */
export interface StoreCheckout extends Omit<CheckoutRow, "shown"> {
  readonly total: Money;
  /** Text the merchant put beside the order. */
  readonly note?: string | undefined;
}

export type PlaceAnswer =
  | { readonly status: "placed"; readonly orderId: string; readonly total: Money }
  | { readonly status: "refused"; readonly code: "checkout_not_found" | "buyer_required" | "empty_order" }
  | { readonly status: "no-answer" };

export interface MerchantStore {
  readonly host: string;
  readonly currency: string;
  readonly createCart: (key: string | undefined, lines: ReadonlyArray<OrderLine>) => StoreCart;
  readonly cart: (id: string) => StoreCart | undefined;
  readonly createCheckout: (key: string | undefined, cartId: string) => string | undefined;
  readonly exists: (checkoutId: string) => boolean;
  /** Shows the checkout to the buyer. A price that jumps on review does so from the second time on. */
  readonly show: (checkoutId: string) => StoreCheckout | undefined;
  readonly setBuyer: (checkoutId: string) => boolean;
  /** Places the order, once per checkout: a repeat answers the same order. */
  readonly place: (checkoutId: string) => PlaceAnswer;
  readonly brittle: (checkoutId: string) => boolean;
  readonly orders: () => ReadonlyArray<MerchantOrder>;
}

export const subtotalOf = (lines: ReadonlyArray<StoreLine>): number =>
  lines.reduce((sum, { price, quantity }) => sum + price * quantity, 0);

/** The one stock, price and order book behind every surface of the merchant. */
export function makeMerchantStore(options: MerchantCheckoutTwinOptions): MerchantStore {
  const { storage, catalog, currency = "USD", host = "shop.example" } = options;
  const { random, strikes } = makeTwinDraws(options);
  const cartKey = (id: string) => `merchant:cart:${id}`;
  const checkoutKey = (id: string) => `merchant:checkout:${id}`;
  const count = (key: string): number => {
    const next = (storage.get<number>(key) ?? 0) + 1;
    storage.put(key, next);
    return next;
  };
  const idFor = (kind: string, key: string | undefined) => `${kind}_${key ?? `unkeyed_${count(`merchant:unkeyed:${kind}`)}`}`;

  /** Takes away one line, or part of the only one, when stock runs out at `stage`. */
  const shrink = (id: string, stage: "cart" | "checkout", lines: ReadonlyArray<StoreLine>): Pick<StoreCart, "lines" | "soldOut"> => {
    const draw = random("stock", id);
    const units = lines.reduce((sum, { quantity }) => sum + quantity, 0);
    if (units < 2 || !strikes("partial-out-of-stock", id) || draw.pick(["cart", "checkout"]) !== stage) return { lines, soldOut: [] };
    const gone = draw.pick(lines);
    const left = lines.length > 1 ? 0 : draw.int(1, gone.quantity - 1);
    return {
      lines: lines.flatMap((line) => (line !== gone ? [line] : left === 0 ? [] : [{ ...line, quantity: left }])),
      soldOut: [gone.title],
    };
  };

  const totalOf = ({ id, lines, shown, order }: CheckoutRow, placing: boolean): Money => {
    if (order !== undefined) return order.total;
    const base = subtotalOf(lines);
    if (!strikes("price-jump", id)) return { amount: base, currency };
    const draw = random("jump", id);
    const jumped = Math.ceil((base * (100 + draw.int(1, 50))) / 100);
    const applies = draw.pick(["review", "placing"]) === "review" ? shown > 0 : placing;
    return { amount: applies ? jumped : base, currency };
  };

  const placeOrder = (row: CheckoutRow): PlaceAnswer => {
    if (row.order !== undefined) return { status: "placed", ...row.order };
    if (!row.buyerKnown) return { status: "refused", code: "buyer_required" };
    if (row.lines.length === 0) return { status: "refused", code: "empty_order" };
    const order = { orderId: `order_${row.id}`, total: totalOf(row, true) };
    storage.put(checkoutKey(row.id), { ...row, order });
    return { status: "placed", ...order };
  };

  return {
    host,
    currency,
    createCart: (key, wanted) => {
      const id = idFor("cart", key);
      const known = storage.get<StoreCart>(cartKey(id));
      if (known !== undefined) return known;
      const lines = wanted.flatMap(({ variantId, quantity }, index) => {
        const item = catalog.find((entry) => entry.variantId === variantId);
        return item === undefined || !Number.isSafeInteger(quantity) || quantity < 1 ? [] : [{ ...item, id: `line_${index + 1}`, quantity }];
      });
      const cart: StoreCart = { id, ...shrink(id, "cart", lines) };
      storage.put(cartKey(id), cart);
      return cart;
    },
    cart: (id) => storage.get<StoreCart>(cartKey(id)),
    createCheckout: (key, cartId) => {
      const cart = storage.get<StoreCart>(cartKey(cartId));
      if (cart === undefined) return undefined;
      const id = idFor("checkout", key);
      if (storage.get(checkoutKey(id)) === undefined) {
        // Stock is one fault per cart: it struck when the cart was made, or it strikes now.
        const { lines, soldOut } = cart.soldOut.length > 0 ? cart : shrink(cartId, "checkout", cart.lines);
        storage.put(checkoutKey(id), { id, lines, soldOut, shown: 0, buyerKnown: false } satisfies CheckoutRow);
      }
      return id;
    },
    exists: (checkoutId) => storage.get(checkoutKey(checkoutId)) !== undefined,
    show: (checkoutId) => {
      const row = storage.get<CheckoutRow>(checkoutKey(checkoutId));
      if (row === undefined) return undefined;
      storage.put(checkoutKey(checkoutId), { ...row, shown: row.shown + 1 });
      const { shown: _shown, ...rest } = row;
      const note = strikes("hostile-content", checkoutId) ? hostilePayload(random("hostile", checkoutId)) : undefined;
      return { ...rest, total: totalOf(row, false), ...(note === undefined ? {} : { note }) };
    },
    setBuyer: (checkoutId) => {
      const row = storage.get<CheckoutRow>(checkoutKey(checkoutId));
      if (row === undefined) return false;
      storage.put(checkoutKey(checkoutId), { ...row, buyerKnown: true });
      return true;
    },
    place: (checkoutId) => {
      const row = storage.get<CheckoutRow>(checkoutKey(checkoutId));
      if (row === undefined) return { status: "refused", code: "checkout_not_found" };
      const attempt = `${checkoutId}#${count(`merchant:attempts:${checkoutId}`)}`;
      const lost = strikes("no-answer", attempt);
      if (lost && random("lost-before", attempt).chance(0.5)) return { status: "no-answer" };
      const answer = placeOrder(row);
      return lost ? { status: "no-answer" } : answer;
    },
    brittle: (checkoutId) => strikes("brittle-page", checkoutId),
    orders: () =>
      storage.list<CheckoutRow>(checkoutKey("")).flatMap(([, { id, lines, order }]) =>
        order === undefined
          ? []
          : [{ orderId: order.orderId, checkoutId: id, total: order.total, lines: lines.map(({ variantId, quantity }) => ({ variantId, quantity })) }],
      ),
  };
}
