import * as path from "node:path";
import * as vm from "node:vm";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { makeMemoryDoStorage } from "../src/testing/dst/index";
import { makeMerchantCheckoutTwin, type MerchantFault, type TwinPage } from "../src/testing/dst/twins/index";

const FAULTS: ReadonlyArray<MerchantFault> = ["price-jump", "partial-out-of-stock", "hostile-content", "brittle-page", "no-answer"];
const CATALOG = [
  { variantId: "v1", title: "Brass lantern", price: 60_000 },
  { variantId: "v2", title: "Wick", price: 2_550 },
];
const LINES = [{ variantId: "v1", quantity: 2 }, { variantId: "v2", quantity: 1 }];
const BASE = 122_550;

const merchant = (seed: number, ...on: ReadonlyArray<MerchantFault>) =>
  makeMerchantCheckoutTwin({
    storage: makeMemoryDoStorage(),
    seed,
    now: () => 0,
    catalog: CATALOG,
    faults: Object.fromEntries(FAULTS.map((fault) => [fault, on.includes(fault) ? 1 : 0])),
  });

interface WireCheckout {
  readonly id: string;
  readonly status: string;
  readonly line_items: ReadonlyArray<{ readonly quantity: number; readonly item: { readonly id: string } }>;
  readonly totals: ReadonlyArray<{ readonly type: string; readonly amount: number }>;
  readonly messages: ReadonlyArray<{ readonly code: string; readonly content: string }>;
  readonly order?: { readonly id: string };
}
const totalOf = ({ totals }: WireCheckout) => totals.find(({ type }) => type === "total")!.amount;

/** A UCP client that knows only the store's host. */
const clientOf = ({ ucp }: ReturnType<typeof merchant>) => {
  const call = async (name: string, args: object): Promise<WireCheckout> => {
    const profile = (await (await ucp.fetch("https://shop.example/.well-known/ucp")).json()) as { ucp: { services: Record<string, [{ endpoint: string }]> } };
    const { endpoint } = profile.ucp.services["dev.ucp.shopping"]![0];
    const response = await ucp.fetch(endpoint, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return ((await response.json()) as { result: { structuredContent: WireCheckout } }).result.structuredContent;
  };
  const key = (name: string) => ({ meta: { "idempotency-key": name } });
  return {
    open: async () => {
      const cart = await call("create_cart", { ...key("c"), cart: { line_items: LINES.map(({ variantId, quantity }) => ({ quantity, item: { id: variantId } })) } });
      return { cart, checkout: await call("create_checkout", { ...key("k"), checkout: { cart_id: cart.id } }) };
    },
    buyer: (id: string) => call("update_checkout", { id, checkout: { buyer: { email: "a@b.example" } } }),
    complete: (id: string) => call("complete_checkout", { id, checkout: { payment: { instruments: [{ id: "i", handler_id: "card", type: "card" }] } } }),
    get: (id: string) => call("get_checkout", { id }),
  };
};

const seeds = Array.from({ length: 40 }, (_, seed) => seed);

describe("MerchantCheckoutTwin over UCP", () => {
  // admits: boundary-io: requests and answers cross as JSON-RPC bytes, and the order book must hold what the wire said
  it("takes a cart to one order through fetch, and rejects any other host", async () => {
    const twin = merchant(1);
    const client = clientOf(twin);
    const { checkout } = await client.open();
    expect(checkout).toMatchObject({ status: "incomplete", continue_url: `https://shop.example/checkout/${checkout.id}` });
    expect(await client.complete(checkout.id)).toMatchObject({ messages: [{ code: "buyer_required" }] });
    expect(await client.buyer(checkout.id)).toMatchObject({ status: "ready_for_complete" });
    const done = await client.complete(checkout.id);
    expect(done.status).toBe("completed");
    expect((await client.complete(checkout.id)).order).toEqual(done.order);
    expect(twin.orders()).toEqual([{ orderId: done.order!.id, checkoutId: checkout.id, total: { amount: BASE, currency: "USD" }, lines: LINES }]);
    await expect(twin.ucp.fetch("https://elsewhere.example/")).rejects.toThrow("fetch failed");
  });

  // admits: algorithmic: when the jump lands decides whether a caller that checks the total once is caught
  it("raises the total after it was shown, before the order or with it", async () => {
    const landed = await Promise.all(
      seeds.map(async (seed) => {
        const twin = merchant(seed, "price-jump");
        const client = clientOf(twin);
        const { checkout } = await client.open();
        expect(totalOf(checkout)).toBe(BASE);
        const reviewed = totalOf(await client.buyer(checkout.id));
        await client.complete(checkout.id);
        const charged = twin.orders()[0]!.total.amount;
        expect(charged).toBeGreaterThan(BASE);
        expect(charged).toBeLessThanOrEqual(BASE * 1.5);
        return reviewed === BASE ? "placing" : "review";
      }),
    );
    expect(new Set(landed)).toEqual(new Set(["placing", "review"]));
  });

  // admits: algorithmic: a partial fill must drop one line, name it once and lower the total to match
  it("fills part of the cart, from the cart on or from the checkout on", async () => {
    const stages = await Promise.all(
      seeds.map(async (seed) => {
        const { cart, checkout } = await clientOf(merchant(seed, "partial-out-of-stock")).open();
        expect(checkout.line_items).toHaveLength(1);
        expect(checkout.messages.map(({ code }) => code)).toEqual(["merchandise_out_of_stock"]);
        expect([120_000, 2_550]).toContain(totalOf(checkout));
        return cart.line_items.length;
      }),
    );
    expect(new Set(stages)).toEqual(new Set([1, 2]));
  });

  // admits: algorithmic: a lost answer must leave an order behind for some seeds and none for others
  it("loses the answer to a completion that a lookup settles", async () => {
    const statuses = await Promise.all(
      seeds.map(async (seed) => {
        const twin = merchant(seed, "no-answer");
        const client = clientOf(twin);
        const { checkout } = await client.open();
        await client.buyer(checkout.id);
        await expect(client.complete(checkout.id)).rejects.toThrow("fetch failed");
        const { status } = await client.get(checkout.id);
        expect(twin.orders()).toHaveLength(status === "completed" ? 1 : 0);
        return status;
      }),
    );
    expect(new Set(statuses)).toEqual(new Set(["completed", "ready_for_complete"]));
  });
});

describe("MerchantCheckoutTwin as a page", () => {
  const open = (twin: ReturnType<typeof merchant>): TwinPage => twin.open(twin.startUrl({ id: "s", lines: LINES }))!;
  const fillAll = (page: TwinPage) => {
    const { elements } = page.snapshot();
    for (const { ref, role } of elements) if (role === "textbox") expect(page.fill(ref, "x")).toBe(true);
    return elements;
  };

  // admits: algorithmic: refs that outlive their snapshot, or a press that pays with an empty form, would hide real script bugs
  it("pays only a filled form, by refs of the latest snapshot", () => {
    const twin = merchant(1);
    const page = open(twin);
    const elements = fillAll(page);
    expect(elements.find(({ name }) => name === "Total")?.text).toBe("$1,225.50");
    const pay = elements.find(({ role }) => role === "button")!.ref;
    const fresh = page.snapshot().elements.find(({ role }) => role === "button")!.ref;
    expect([page.click(pay), page.click(fresh)]).toEqual([false, true]);
    expect(page.snapshot()).toMatchObject({ url: expect.stringContaining("/thanks/"), elements: [{ name: "Order number", text: twin.orders()[0]!.orderId }, {}] });

    const empty = merchant(2);
    const blank = open(empty);
    blank.click(blank.snapshot().elements.find(({ role }) => role === "button")!.ref);
    expect(empty.orders()).toEqual([]);
    expect(empty.open("https://elsewhere.example/checkout/1")).toBeUndefined();
  });

  // admits: algorithmic: a rename that also moved the autocomplete token would leave nothing for a script to heal by
  it("renames fields and the button when brittle, and keeps autocomplete tokens", () => {
    const shape = (...on: ReadonlyArray<MerchantFault>) => open(merchant(1, ...on)).snapshot().elements.filter(({ role }) => role !== "text");
    const calm = shape();
    const brittle = shape("brittle-page");
    expect(brittle.map(({ autocomplete }) => autocomplete)).toEqual(calm.map(({ autocomplete }) => autocomplete));
    brittle.forEach(({ name }, index) => expect(name).not.toBe(calm[index]!.name));
  });

  // admits: integration: one store behind three surfaces; a payload or order that reached only one of them would go unseen
  it("shows a hostile note on every surface and takes an order through page tools", () => {
    const payloads = seeds.map((seed) => {
      const twin = merchant(seed, "hostile-content");
      const page = open(twin);
      const note = page.snapshot().elements.find(({ name }) => name === "Order note")?.text;
      const id = twin.startUrl({ id: "s", lines: LINES }).split("/").at(-1)!;
      expect(page.callTool("review_order", {})).toMatchObject({ value: { note, total: { amount: BASE } } });
      expect(twin.ucp.callTool("get_checkout", { id })).toMatchObject({ result: { structuredContent: { messages: [{ content: note }] } } });
      expect(page.callTool("place_order", { cardNumber: "x" })).toEqual({ status: "refused", code: "buyer_required" });
      page.callTool("set_buyer", { email: "a@b.example" });
      expect(page.callTool("place_order", { cardNumber: "x" })).toMatchObject({ value: { orderId: twin.orders()[0]!.orderId } });
      return note;
    });
    expect(payloads.every((note) => note !== undefined && note !== "")).toBe(true);
    expect(new Set(payloads).size).toBeGreaterThan(5);
  });
});

describe("twins as a browser bundle", () => {
  // admits: boundary-io: the built bundle, run where `process`, `fetch` and `require` are absent; a host global or a network call shows only when it executes
  it("runs all three with no host global", () => {
    const { outputFiles } = buildSync({
      stdin: {
        contents: `export * from "./src/testing/dst/twins/index.ts"; export { makeMemoryDoStorage } from "./src/testing/dst/index.ts"; export { runDst } from "./src/testing/dst/index.ts"; export { railSuite } from "./test/fixtures/dst-rail-suite.ts";`,
        resolveDir: path.resolve(import.meta.dirname, ".."),
      },
      bundle: true,
      minify: true,
      platform: "browser",
      format: "iife",
      globalName: "dst",
      write: false,
    });
    const page = vm.createContext({ performance });
    vm.runInContext(outputFiles[0]!.text, page);
    expect(vm.runInContext(`dst.runDst(dst.railSuite(), { seeds: { start: 1, count: 50 } }).status`, page)).toBe("pass");
    const cart = `dst.makeMerchantCheckoutTwin({ storage: dst.makeMemoryDoStorage(), seed: 1, now: () => 0, catalog: [{ variantId: "v", title: "T", price: 5 }] })`;
    expect(vm.runInContext(`JSON.stringify(${cart}.ucp.callTool("create_cart", { cart: { line_items: [{ quantity: 1, item: { id: "v" } }] } }))`, page)).toContain(`"amount":5`);
  });
});
