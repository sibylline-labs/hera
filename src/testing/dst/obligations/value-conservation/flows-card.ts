import { makeCardIssuerTwin } from "../../twins/card-issuer.js";
import { makeMerchantCheckoutTwin } from "../../twins/merchant/index.js";
import type { DstContext, DstSuspend } from "../../types.js";
import { applyCardEvent, type Book, holdLines } from "./book.js";
import { drain } from "../shared/drain.js";
import { type AuthMeta, type ErrandLeg, USD, usd, WALLET_AVAILABLE, type ValueConservationEnv, type ValueConservationMessage } from "./model.js";

export const CATALOG = [
  { variantId: "v1", title: "Lamp", price: 1_299 },
  { variantId: "v2", title: "Shade", price: 333 },
] as const;

/** Every merchant sells the same two items at its own multiple of the base price. */
export const merchantTwin = ({ peer }: DstContext<undefined>, merchant: string, seed: number, env: ValueConservationEnv) =>
  makeMerchantCheckoutTwin({
    storage: peer(`merchant:${merchant}`).storage,
    seed,
    now: env.now,
    host: `${merchant}.example`,
    catalog: CATALOG.map((item) => ({ ...item, price: item.price + merchant.charCodeAt(merchant.length - 1) })),
  });

export const issuerTwin = ({ peer }: DstContext<undefined>, seed: number, env: ValueConservationEnv) =>
  makeCardIssuerTwin({ storage: peer("issuer").storage, seed, now: env.now });

type Answer = Generator<DstSuspend, string, unknown>;

/** The card side of one purchase of `amount`, split across `legs` when it clears: hold, decide, then follow the network to its end. */
function* authorize(context: DstContext<undefined>, book: Book, env: ValueConservationEnv, input: {
  readonly id: string;
  readonly amount: number;
  readonly legs: AuthMeta["legs"];
  readonly twinSeed: number;
}): Answer {
  const { ledger } = book;
  const authorizationId = `auth_${input.id}`;
  if (ledger.meta<AuthMeta>("auth", authorizationId) === undefined) {
    ledger.setMeta("auth", authorizationId, { state: "pending", amount: input.amount, legs: input.legs } satisfies AuthMeta);
  }
  const issuer = issuerTwin(context, input.twinSeed, env);
  const { request, latencyMs } = issuer.purchase({
    id: input.id,
    cardId: "card_1",
    amount: usd(input.amount),
    merchant: { id: input.legs[0]?.merchant ?? "walk-in", name: "Lantern Shop", mcc: "5719" },
  });
  yield latencyMs;
  // The decision and the hold happen in one slice, so no copy of this step can hold the same funds twice.
  const auth = ledger.meta<AuthMeta>("auth", authorizationId)!;
  if (auth.state === "pending") {
    const inTime = env.now() <= request.respondByMs;
    const funded = ledger.balance(WALLET_AVAILABLE, USD) >= auth.amount;
    if (inTime && funded && ledger.post(`hold:${authorizationId}`, holdLines(auth.amount))) {
      ledger.setMeta("auth", authorizationId, { ...auth, state: "held", heldAtMs: env.now() } satisfies AuthMeta);
      issuer.respond(authorizationId, "00");
    } else {
      ledger.setMeta("auth", authorizationId, { ...auth, state: "declined" } satisfies AuthMeta);
      if (inTime) issuer.respond(authorizationId, "51");
    }
  } else if (auth.state === "held") {
    issuer.respond(authorizationId, "00");
  }
  yield* drain(issuer.webhooks, env.now, (event) => applyCardEvent(book, event));
  return ledger.meta<AuthMeta>("auth", authorizationId)!.state;
}

export function* spend(context: DstContext<undefined>, book: Book, env: ValueConservationEnv, message: Extract<ValueConservationMessage, { op: "spend" }>): Answer {
  return yield* authorize(context, book, env, { id: message.id, amount: message.amount, legs: [{ merchant: "walk-in", weight: 1 }], twinSeed: message.twinSeed });
}

/** One checkout at one merchant: what it charged for what was filled, or 0 when it never placed the order. */
function* checkout(context: DstContext<undefined>, leg: ErrandLeg, id: string, seed: number, env: ValueConservationEnv): Generator<DstSuspend, number, unknown> {
  const merchant = merchantTwin(context, leg.merchant, seed, env);
  const key = `${id}:${leg.merchant}`;
  const meta = { "idempotency-key": key };
  const cart = merchant.ucp.callTool("create_cart", { meta, cart: { line_items: [{ item: { id: leg.variantId }, quantity: leg.quantity }] } });
  yield;
  const cartId = cart.status === "answer" ? cart.result.structuredContent["id"] : undefined;
  const made = merchant.ucp.callTool("create_checkout", { meta, checkout: { cart_id: cartId } });
  const checkoutId = made.status === "answer" ? made.result.structuredContent["id"] : undefined;
  yield;
  if (typeof checkoutId !== "string") return 0;
  merchant.ucp.callTool("update_checkout", { id: checkoutId, checkout: { buyer: { email: "buyer@example.com" } } });
  yield;
  merchant.ucp.callTool("complete_checkout", { id: checkoutId, checkout: { payment: { instruments: [{ id: "card" }] } } });
  yield;
  return merchant.orders().find((order) => order.checkoutId === checkoutId)?.total.amount ?? 0;
}

/** Merchants fill what they can; the card is held for what they filled and cleared across them by weight. */
export function* errand(context: DstContext<undefined>, book: Book, env: ValueConservationEnv, message: Extract<ValueConservationMessage, { op: "errand" }>): Answer {
  const authorizationId = `auth_${message.id}`;
  if (book.ledger.meta<AuthMeta>("auth", authorizationId) === undefined) {
    const legs: Array<{ merchant: string; weight: number }> = [];
    for (const leg of message.legs) {
      legs.push({ merchant: leg.merchant, weight: yield* checkout(context, leg, message.id, message.twinSeed, env) });
    }
    const filled = legs.filter(({ weight }) => weight > 0);
    const amount = filled.reduce((sum, { weight }) => sum + weight, 0);
    // The first copy to get here settles which legs filled; later copies and retries keep its answer.
    if (book.ledger.meta<AuthMeta>("auth", authorizationId) === undefined && amount > 0) {
      book.ledger.setMeta("auth", authorizationId, { state: "pending", amount, legs: filled } satisfies AuthMeta);
    }
  }
  const auth = book.ledger.meta<AuthMeta>("auth", authorizationId);
  if (auth === undefined) return "nothing-filled";
  return yield* authorize(context, book, env, { id: message.id, amount: auth.amount, legs: auth.legs, twinSeed: message.twinSeed });
}
