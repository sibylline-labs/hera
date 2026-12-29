import { type MerchantStore, type StoreCart, type StoreCheckout, type StoreLine, subtotalOf } from "./store.js";
import type { OrderLine } from "./types.js";

type Json = Readonly<Record<string, unknown>>;

/** The `result` of an MCP `tools/call`. */
export interface UcpToolResult {
  readonly isError?: true;
  readonly structuredContent: Json;
}

export type UcpToolAnswer =
  | { readonly status: "answer"; readonly result: UcpToolResult }
  | { readonly status: "unknown-tool" }
  /** The connection was lost: look the checkout up with `get_checkout`. */
  | { readonly status: "no-answer" };

/** The part of `fetch` a UCP client calls. */
export type TwinFetch = (input: string, init?: { readonly method?: string; readonly body?: unknown }) => Promise<Response>;

export interface MerchantUcp {
  /** One UCP tool call: `create_cart`, `get_cart`, `create_checkout`, `update_checkout`, `complete_checkout` or `get_checkout`. */
  readonly callTool: (name: string, args: Json) => UcpToolAnswer;
  /** The same store over HTTP: `/.well-known/ucp` and MCP JSON-RPC. It rejects for any other host, and nothing leaves the process. */
  readonly fetch: TwinFetch;
}

const PROTOCOL = "dev.ucp.shopping";

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const at = (value: unknown, ...path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>((inner, key) => (isRecord(inner) && Object.hasOwn(inner, key) ? inner[key] : undefined), value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const items = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const requestedLines = (args: Json): ReadonlyArray<OrderLine> =>
  items(at(args, "cart", "line_items")).map((line) => ({ variantId: text(at(line, "item", "id")) ?? "", quantity: Number(at(line, "quantity")) }));

const answer = (structuredContent: Json): UcpToolAnswer => ({ status: "answer", result: { structuredContent } });
const refuse = (code: string): UcpToolAnswer => ({
  status: "answer",
  result: { isError: true, structuredContent: { messages: [{ type: "error", code, content: code.replaceAll("_", " ") }] } },
});

const wireLine = ({ id, quantity, variantId, title, price }: StoreLine) => ({ id, quantity, item: { id: variantId, title, price } });
const soldOutMessages = ({ soldOut }: StoreCart) =>
  soldOut.map((title) => ({ type: "warning", code: "merchandise_out_of_stock", content: `'${title}' is sold out.`, severity: "recoverable" }));

export function makeMerchantUcp(store: MerchantStore): MerchantUcp {
  const { currency, host } = store;
  const endpoint = `https://${host}/api/ucp/mcp`;

  const wireCart = (cart: StoreCart): Json => {
    const amount = subtotalOf(cart.lines);
    return {
      id: cart.id,
      currency,
      line_items: cart.lines.map(wireLine),
      totals: [{ type: "subtotal", amount }, { type: "total", amount }],
      messages: soldOutMessages(cart),
    };
  };
  const wireCheckout = (checkout: StoreCheckout): Json => ({
    id: checkout.id,
    status: checkout.order !== undefined ? "completed" : checkout.buyerKnown ? "ready_for_complete" : "incomplete",
    currency,
    line_items: checkout.lines.map(wireLine),
    totals: [{ type: "subtotal", amount: checkout.total.amount }, { type: "total", amount: checkout.total.amount }],
    messages: [
      ...soldOutMessages(checkout),
      ...(checkout.note === undefined ? [] : [{ type: "info", code: "merchant_note", content: checkout.note }]),
    ],
    continue_url: `https://${host}/checkout/${checkout.id}`,
    ...(checkout.order === undefined ? {} : { order: { id: checkout.order.orderId } }),
    ucp: { payment_handlers: { card: [{ id: "card" }] } },
  });
  const shown = (checkoutId: string | undefined): UcpToolAnswer => {
    const checkout = checkoutId === undefined ? undefined : store.show(checkoutId);
    return checkout === undefined ? refuse("checkout_not_found") : answer(wireCheckout(checkout));
  };

  const callTool = (name: string, args: Json): UcpToolAnswer => {
    const key = text(at(args, "meta", "idempotency-key"));
    const id = text(at(args, "id"));
    switch (name) {
      case "create_cart":
        return answer(wireCart(store.createCart(key, requestedLines(args))));
      case "get_cart": {
        const cart = id === undefined ? undefined : store.cart(id);
        return cart === undefined ? refuse("cart_not_found") : answer(wireCart(cart));
      }
      case "create_checkout": {
        const checkoutId = store.createCheckout(key, text(at(args, "checkout", "cart_id")) ?? "");
        return checkoutId === undefined ? refuse("cart_not_found") : shown(checkoutId);
      }
      case "update_checkout":
        if (id !== undefined && text(at(args, "checkout", "buyer", "email")) !== undefined) store.setBuyer(id);
        return shown(id);
      case "get_checkout":
        return shown(id);
      case "complete_checkout": {
        if (items(at(args, "checkout", "payment", "instruments")).length === 0) return refuse("payment_required");
        const placed = store.place(id ?? "");
        if (placed.status === "no-answer") return placed;
        return placed.status === "refused" ? refuse(placed.code) : shown(id);
      }
      default:
        return { status: "unknown-tool" };
    }
  };

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const rpc = (body: unknown): Response => {
    let request: unknown;
    try {
      request = JSON.parse(String(body));
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    const id = at(request, "id") ?? null;
    const name = text(at(request, "params", "name"));
    const args = at(request, "params", "arguments");
    if (at(request, "method") !== "tools/call" || name === undefined) return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
    const called = callTool(name, isRecord(args) ? args : {});
    if (called.status === "no-answer") throw new TypeError("fetch failed");
    if (called.status === "unknown-tool") return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } });
    return json({ jsonrpc: "2.0", id, result: called.result });
  };

  return {
    callTool,
    fetch: async (input, init) => {
      if (input === endpoint) return init?.method === "POST" ? rpc(init.body) : json({ error: "method not allowed" }, 405);
      if (input === `https://${host}/.well-known/ucp`) return json({ ucp: { services: { [PROTOCOL]: [{ transport: "mcp", endpoint }] } } });
      if (input.startsWith(`https://${host}/`)) return json({ error: "not found" }, 404);
      throw new TypeError("fetch failed");
    },
  };
}
