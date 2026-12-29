import { type OpenMerchantPage, makeMerchantPages } from "./page.js";
import { makeMerchantStore } from "./store.js";
import type { MerchantCheckoutTwinOptions, MerchantOrder, OrderLine } from "./types.js";
import { makeMerchantUcp, type MerchantUcp } from "./ucp.js";

export interface MerchantCheckoutTwin {
  /** The store for an agent that speaks UCP. */
  readonly ucp: MerchantUcp;
  /** Opens a checkout page to read, fill and click, or to call its WebMCP tools; `undefined` for a URL the store does not serve. */
  readonly open: OpenMerchantPage;
  /** A page with `lines` already in its cart, for an agent that starts in a browser. The same id gives the same page. */
  readonly startUrl: (start: { readonly id: string; readonly lines: ReadonlyArray<OrderLine> }) => string;
  /** Every order the merchant holds, for an invariant to compare with what the agent believes. */
  readonly orders: () => ReadonlyArray<MerchantOrder>;
}

/** One merchant behind three surfaces: UCP tools, WebMCP page tools and a plain page. */
export function makeMerchantCheckoutTwin(options: MerchantCheckoutTwinOptions): MerchantCheckoutTwin {
  const store = makeMerchantStore(options);
  return {
    ucp: makeMerchantUcp(store),
    open: makeMerchantPages(store),
    startUrl: ({ id, lines }) => {
      const checkoutId = store.createCheckout(`start_${id}`, store.createCart(`start_${id}`, lines).id)!;
      return `https://${store.host}/checkout/${checkoutId}`;
    },
    orders: store.orders,
  };
}
