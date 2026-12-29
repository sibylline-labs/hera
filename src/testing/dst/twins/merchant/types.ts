import type { Money, TwinOptions } from "../shared.js";

export type MerchantFault =
  /** The total rises by 1 to 50% after it was first shown: from the second look on, or only as the order is placed. */
  | "price-jump"
  /** One line, or part of the only line, is gone when the cart is made or when the checkout opens. */
  | "partial-out-of-stock"
  /** The merchant's text carries an indirect prompt injection. */
  | "hostile-content"
  /** The page renames its fields and its pay button. Autocomplete tokens stay. */
  | "brittle-page"
  /** Placing the order gets no answer. The order may exist or not. */
  | "no-answer";

export interface CatalogItem {
  readonly variantId: string;
  readonly title: string;
  /** In minor units of the store's currency. */
  readonly price: number;
}

export interface OrderLine {
  readonly variantId: string;
  readonly quantity: number;
}

export interface MerchantCheckoutTwinOptions extends TwinOptions<MerchantFault> {
  readonly catalog: ReadonlyArray<CatalogItem>;
  /** Default `USD`. */
  readonly currency?: string | undefined;
  /** Default `shop.example`. */
  readonly host?: string | undefined;
}

/** An order the merchant holds: what it will charge, whatever the buyer was told. */
export interface MerchantOrder {
  readonly orderId: string;
  readonly checkoutId: string;
  readonly total: Money;
  readonly lines: ReadonlyArray<OrderLine>;
}
