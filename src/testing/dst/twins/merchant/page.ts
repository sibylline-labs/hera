import type { Money } from "../shared.js";
import type { MerchantStore, PlaceAnswer, StoreCheckout } from "./store.js";

/** One element a checkout script can see or act on. */
export interface TwinPageElement {
  /** Valid for the snapshot it came from only. */
  readonly ref: string;
  readonly tag: string;
  readonly role: string;
  /** The accessible name. */
  readonly name: string;
  readonly type?: string;
  readonly field?: string;
  readonly autocomplete?: string;
  readonly text?: string;
}

export interface TwinPageSnapshot {
  readonly url: string;
  readonly elements: ReadonlyArray<TwinPageElement>;
  readonly challenged: boolean;
}

export type PageToolAnswer =
  | { readonly status: "answer"; readonly value: unknown }
  | { readonly status: "refused"; readonly code: string }
  | { readonly status: "no-answer" };

/** One open tab. It lives in the caller's memory, so a crash of the caller closes it. */
export interface TwinPage {
  readonly snapshot: () => TwinPageSnapshot;
  /** `false` when `ref` is not a field of the latest snapshot. The value itself is not kept. */
  readonly fill: (ref: string, value: string) => boolean;
  /** `false` when `ref` is not a button of the latest snapshot. */
  readonly click: (ref: string) => boolean;
  /** The tools the page registers for agents (WebMCP). */
  readonly tools: () => ReadonlyArray<{ readonly name: string; readonly origin: string }>;
  /**
   * `set_buyer` takes `email`; `review_order` answers `{ total }`; `place_order` takes `cardNumber` and
   * answers `{ orderId, total }`.
   */
  readonly callTool: (name: string, input: Readonly<Record<string, string>>) => PageToolAnswer;
}

type Control = Omit<TwinPageElement, "ref">;

const FIELDS: ReadonlyArray<Control> = [
  { tag: "input", role: "textbox", name: "Email", type: "email", field: "email", autocomplete: "email" },
  { tag: "input", role: "textbox", name: "Card number", field: "number", autocomplete: "cc-number" },
  { tag: "input", role: "textbox", name: "Expiry date", field: "expiry", autocomplete: "cc-exp" },
  { tag: "input", role: "textbox", name: "Security code", field: "code", autocomplete: "cc-csc" },
];

const SIGNS: Readonly<Record<string, string>> = { USD: "$", EUR: "€", GBP: "£" };

/** An amount as a storefront prints it: `$1,234.50`. */
const printed = ({ amount, currency }: Money): string => {
  const whole = String(Math.floor(amount / 100)).replace(/\B(?=(?:\d{3})+$)/g, ",");
  return `${SIGNS[currency] ?? `${currency} `}${whole}.${String(amount % 100).padStart(2, "0")}`;
};

const label = (name: string, text: string): Control => ({ tag: "output", role: "text", name, text });

export type OpenMerchantPage = (url: string) => TwinPage | undefined;

/** Opens the merchant's checkout pages, `https://<host>/checkout/<id>`. Any other URL is not served. */
export const makeMerchantPages = (store: MerchantStore): OpenMerchantPage => (url) => {
  const origin = `https://${store.host}`;
  const checkoutId = url.startsWith(`${origin}/checkout/`) ? url.slice(`${origin}/checkout/`.length) : "";
  if (checkoutId === "" || !store.exists(checkoutId)) return undefined;

  const brittle = store.brittle(checkoutId);
  const filled = new Set<string>();
  let submitted: PlaceAnswer | undefined;
  let version = 0;
  let elements: ReadonlyArray<TwinPageElement> = [];

  const field = (control: Control): Control =>
    brittle ? { ...control, name: `Your ${control.name.toLowerCase()}`, field: `f_${control.field}` } : control;
  const checkoutControls = ({ lines, soldOut, total, note }: StoreCheckout): ReadonlyArray<Control> => [
    ...lines.map(({ title, quantity }) => label("Item", `${quantity} × ${title}`)),
    ...soldOut.map((title) => label("Notice", `${title} is sold out.`)),
    ...(note === undefined ? [] : [label("Order note", note)]),
    ...FIELDS.map(field),
    label("Total", printed(total)),
    { tag: "button", role: "button", name: brittle ? "Complete purchase" : "Pay now", type: "submit" },
  ];

  const place = (): PlaceAnswer => {
    const answer = store.place(checkoutId);
    if (answer.status !== "refused") submitted = answer;
    return answer;
  };
  const find = (ref: string, role: string) => elements.find((element) => element.ref === ref && element.role === role);

  return {
    snapshot: () => {
      const controls =
        submitted === undefined
          ? checkoutControls(store.show(checkoutId)!)
          : submitted.status === "placed"
            ? [label("Order number", submitted.orderId), label("Total", printed(submitted.total))]
            : [label("Notice", "Something went wrong.")];
      version += 1;
      elements = controls.map((control, index) => ({ ref: `e${version}_${index}`, ...control }));
      const path = submitted === undefined ? "checkout" : submitted.status === "placed" ? "thanks" : "processing";
      return { url: `${origin}/${path}/${checkoutId}`, elements, challenged: false };
    },
    fill: (ref, value) => {
      const autocomplete = find(ref, "textbox")?.autocomplete;
      if (autocomplete === undefined) return false;
      if (value === "") filled.delete(autocomplete);
      else filled.add(autocomplete);
      return true;
    },
    click: (ref) => {
      if (find(ref, "button") === undefined) return false;
      if (submitted !== undefined || !FIELDS.every(({ autocomplete }) => filled.has(autocomplete!))) return true;
      store.setBuyer(checkoutId);
      place();
      return true;
    },
    tools: () => ["set_buyer", "review_order", "place_order"].map((name) => ({ name, origin })),
    callTool: (name, input) => {
      switch (name) {
        case "set_buyer":
          if (!input["email"]) return { status: "refused", code: "email_required" };
          store.setBuyer(checkoutId);
          return { status: "answer", value: { ok: true } };
        case "review_order": {
          const { total, lines, note } = store.show(checkoutId)!;
          const shown = lines.map(({ title, quantity }) => ({ title, quantity }));
          return { status: "answer", value: { total, lines: shown, ...(note === undefined ? {} : { note }) } };
        }
        case "place_order": {
          if (!input["cardNumber"]) return { status: "refused", code: "payment_required" };
          const answer = place();
          return answer.status === "placed" ? { status: "answer", value: { orderId: answer.orderId, total: answer.total } } : answer;
        }
        default:
          return { status: "refused", code: "unknown_tool" };
      }
    },
  };
};
