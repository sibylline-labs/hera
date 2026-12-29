import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { assertDstPassed, type DoStorage, makeMemoryDoStorage, makeSqlDoStorage, runDst } from "../src/testing/dst/index";
import {
  type CardIssuerFault,
  makeCardIssuerTwin,
  makeMoneyRailTwin,
  type MoneyRailEvent,
  type MoneyRailFault,
  type Rail,
  type TransferInput,
} from "../src/testing/dst/twins/index";
import { makeTestDurableObjectState } from "../src/testing/durable-object/index";
import { advanceClock, runTest, setClock } from "../src/testing/runner/index";
import { type RailBug, railSuite } from "./fixtures/dst-rail-suite";

const usd = (amount: number) => ({ amount, currency: "USD" });
const DAY_MS = 86_400_000;

const calm = <F extends string>(kinds: ReadonlyArray<F>, on: ReadonlyArray<F> = []) =>
  Object.fromEntries(kinds.map((kind) => [kind, on.includes(kind) ? 1 : 0])) as Record<F, number>;
const CARD_FAULTS: ReadonlyArray<CardIssuerFault> = ["slow-request", "timeout-after-approve", "partial-capture", "reversal", "duplicate-clearing", "mcc-mismatch"];
const RAIL_FAULTS: ReadonlyArray<MoneyRailFault> = ["delayed-webhook", "reordered-webhook", "duplicate-webhook", "return", "short-quote", "no-answer"];

/** A twin on a clock the test moves, with only the faults in `on`. */
const issuer = (seed: number, on: ReadonlyArray<CardIssuerFault> = []) => {
  const clock = { ms: 1_000 };
  const twin = makeCardIssuerTwin({ storage: makeMemoryDoStorage(), seed, now: () => clock.ms, faults: calm(CARD_FAULTS, on) });
  const buy = (id: string, amount = 5_000) => twin.purchase({ id, cardId: "c1", amount: usd(amount), merchant: { id: "m1", name: "Shop", mcc: "5719" } }).request;
  return { clock, twin, buy };
};
const rail = (seed: number, on: ReadonlyArray<MoneyRailFault> = []) => {
  const clock = { ms: 1_000 };
  const twin = makeMoneyRailTwin({ storage: makeMemoryDoStorage(), seed, now: () => clock.ms, faults: calm(RAIL_FAULTS, on) });
  const send = (over: Partial<TransferInput> = {}) =>
    twin.createTransfer({ idempotencyKey: "k1", rail: "ach", direction: "credit", account: "a1", amount: usd(5_000), ...over });
  return { clock, twin, send };
};

describe("CardIssuerTwin", () => {
  // admits: algorithmic: capture, void, duplicate and category branches each change which events and what final record an approval ends in
  it("ends an approval as each fault says", () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const end = (...on: ReadonlyArray<CardIssuerFault>) => {
        const { clock, twin, buy } = issuer(seed, on);
        const { authorizationId } = buy("p1");
        twin.respond(authorizationId, "00");
        expect(twin.authorization(authorizationId)?.status).toBe("approved");
        clock.ms += 30 * DAY_MS;
        return { record: twin.authorization(authorizationId)!, events: twin.webhooks.due().map(({ event }) => event) };
      };
      expect(end()).toMatchObject({ record: { status: "cleared", clearedAmount: 5_000 }, events: [{ type: "clearing.posted", mti: "0220", amount: usd(5_000), mcc: "5719" }] });
      expect(end("reversal")).toMatchObject({ record: { status: "reversed", clearedAmount: 0 }, events: [{ type: "authorization.reversed", mti: "0420", reason: "merchant-void" }] });

      const partial = end("partial-capture");
      expect(partial.record.clearedAmount).toBeGreaterThan(0);
      expect(partial.record.clearedAmount).toBeLessThan(5_000);
      expect(partial.events).toMatchObject([{ amount: usd(partial.record.clearedAmount) }]);

      const [first, second] = end("duplicate-clearing").events;
      expect(second).toEqual({ ...first, id: second!.id });
      expect(second!.id).not.toBe(first!.id);
      expect(end("mcc-mismatch").events).not.toMatchObject([{ mcc: "5719" }]);
    }
  });

  // admits: algorithmic: a lost, a late and a missing answer must all release the hold, and an answer in time must not
  it("reverses an authorization whose decision it did not get in time, and says nothing to the program", () => {
    const outcome = (on: ReadonlyArray<CardIssuerFault>, act: (at: ReturnType<typeof issuer>, id: string) => void) => {
      const at = issuer(7, on);
      const { authorizationId, respondByMs } = at.buy("p1");
      at.clock.ms = respondByMs;
      act(at, authorizationId);
      at.clock.ms += 30 * DAY_MS;
      return { status: at.twin.authorization(authorizationId)?.status, reasons: at.twin.webhooks.due().map(({ event }) => event.type === "authorization.reversed" && event.reason) };
    };
    const timedOut = { status: "reversed", reasons: ["response-timeout"] };
    expect(outcome([], () => {})).toEqual(timedOut);
    expect(outcome(["timeout-after-approve"], ({ twin }, id) => twin.respond(id, "00"))).toEqual(timedOut);
    expect(outcome([], ({ twin, clock }, id) => { clock.ms += 1; twin.respond(id, "00"); })).toEqual(timedOut);
    expect(outcome([], ({ twin }, id) => { twin.respond(id, "51"); twin.respond(id, "00"); })).toEqual({ status: "declined", reasons: [] });
  });
});

describe("MoneyRailTwin", () => {
  const eventsOf = (seed: number, on: ReadonlyArray<MoneyRailFault>, kind: Rail = "ach") => {
    const { clock, twin, send } = rail(seed, on);
    send({ rail: kind });
    clock.ms += 90 * DAY_MS;
    return { status: twin.findTransfer("k1")!.status, code: twin.findTransfer("k1")!.returnCode, events: twin.webhooks.due().map(({ event }) => event) };
  };
  const order = (events: ReadonlyArray<MoneyRailEvent>) => events.map(({ sequence }) => sequence);

  // admits: algorithmic: due-time arithmetic decides arrival order, copies and lateness; a wrong sign gives a calm rail that looks faulty
  it("delivers late, out of order and twice, as each fault says", () => {
    let lateReturns = 0;
    for (let seed = 0; seed < 40; seed += 1) {
      expect(eventsOf(seed, [])).toMatchObject({ status: "settled", events: [{ status: "processing" }, { status: "settled" }] });
      expect(order(eventsOf(seed, ["reordered-webhook"]).events)).toEqual([2, 1]);
      const twice = eventsOf(seed, ["duplicate-webhook"]).events;
      expect(twice).toHaveLength(3);
      expect(new Set(twice.map(({ id }) => id)).size).toBe(2);

      const returned = eventsOf(seed, ["return"]);
      expect(returned).toMatchObject({ status: "returned", code: expect.stringMatching(/^R\d\d$/) });
      expect(returned.events.at(-1)?.returnCode).toBe(returned.code);
      if (returned.events.length === 3) lateReturns += 1;
      expect(eventsOf(seed, ["return"], "usdc")).toMatchObject({ code: "transaction-reverted", events: [{}, { status: "returned" }] });
    }
    expect(lateReturns).toBeGreaterThan(0);
    expect(lateReturns).toBeLessThan(40);
  });

  // admits: algorithmic: key, quote and amount checks each guard money; a missed branch moves it twice or at a dead price
  it("refuses a reused key, a bad amount and a quote that is expired, used or for another amount", () => {
    const { clock, twin, send } = rail(3);
    const quoted = twin.quote({ id: "q", sell: usd(10_000), buyCurrency: "USDC" });
    if (quoted.status !== "quoted") throw new Error(quoted.code);
    const { quote } = quoted;
    // 100.00 USD less 5 to 80 basis points.
    expect(quote.buy.amount).toBeGreaterThanOrEqual(99_200_000);
    expect(quote.buy.amount).toBeLessThanOrEqual(99_950_000);

    expect(send({ quoteId: quote.id })).toEqual({ status: "refused", code: "quote-mismatch" });
    expect(send({ quoteId: "nope" })).toEqual({ status: "refused", code: "quote-unknown" });
    expect(send({ amount: usd(0.5) })).toEqual({ status: "refused", code: "invalid-amount" });
    const made = send({ amount: usd(10_000), quoteId: quote.id });
    expect(made).toMatchObject({ status: "accepted", transfer: { status: "created", delivers: quote.buy } });
    clock.ms = quote.expiresAtMs;
    expect(send({ amount: usd(10_000), quoteId: quote.id })).toEqual(made);
    expect(send({ amount: usd(10_001) })).toEqual({ status: "refused", code: "idempotency-key-reused" });
    expect(send({ idempotencyKey: "k2", amount: usd(10_000), quoteId: quote.id })).toEqual({ status: "refused", code: "quote-used" });

    const next = twin.quote({ id: "q", sell: usd(10_000), buyCurrency: "EUR" });
    if (next.status !== "quoted") throw new Error(next.code);
    clock.ms = next.quote.expiresAtMs;
    expect(send({ idempotencyKey: "k3", amount: usd(10_000), quoteId: next.quote.id })).toEqual({ status: "refused", code: "quote-expired" });
    expect(twin.transfers()).toHaveLength(1);
  });

  // admits: algorithmic: a lost answer must hide both outcomes, or a caller that never looks up would pass
  it("loses answers for transfers that exist and for transfers that do not", () => {
    const exists = Array.from({ length: 40 }, (_, seed) => {
      const { twin, send } = rail(seed, ["no-answer"]);
      expect(send()).toEqual({ status: "no-answer" });
      return twin.findTransfer("k1") !== undefined;
    });
    expect(new Set(exists)).toEqual(new Set([true, false]));
  });
});

describe("twins in a simulation", () => {
  // admits: algorithmic: a draw taken from a shared stream would change every later answer when one call moves, and break shrinking
  it("answers the same for a seed whatever order the operations run in", () => {
    const run = (ids: ReadonlyArray<string>) => {
      const clock = { ms: 0 };
      const cards = makeCardIssuerTwin({ storage: makeMemoryDoStorage(), seed: 11, now: () => clock.ms });
      const money = makeMoneyRailTwin({ storage: makeMemoryDoStorage(), seed: 11, now: () => clock.ms });
      for (const id of ids) {
        const { request } = cards.purchase({ id, cardId: "c", amount: usd(900), merchant: { id: "m", name: "Shop", mcc: "5719" } });
        cards.respond(request.authorizationId, "00");
        money.createTransfer({ idempotencyKey: id, rail: "ach", direction: "debit", account: id, amount: usd(900) });
      }
      clock.ms = 90 * DAY_MS;
      return [cards.webhooks.due(), cards.authorizations(), money.webhooks.due(), money.transfers()];
    };
    const ids = Array.from({ length: 20 }, (_, index) => `op${index}`);
    expect(run([...ids].reverse())).toEqual(run(ids));
  });

  // admits: integration: kernel, issuer and rail together; a twin whose record disagrees with its own webhooks fails the hardened ledger
  it("lets a hardened ledger agree with both rails, and catches each planted bug", () => {
    assertDstPassed(runDst(railSuite(), { seeds: { start: 1, count: 250 } }));
    const caught = (bug: RailBug) => runDst(railSuite(bug), { seeds: { start: 1, count: 100 } }).shrunkCounterexample?.invariantViolated;
    expect(caught("captures-every-presentment")).toBe("cards-agree-with-the-network");
    expect(caught("ignores-timeouts")).toBe("cards-agree-with-the-network");
    expect(caught("sends-unkeyed")).toBe("one-transfer-per-intent");
    expect(caught("ignores-sequence")).toBe("transfers-agree-with-the-rail");
  }, 60_000);

  // admits: integration: the Durable Object SQLite harness and the HeraTest clock, which the in-memory path never touches
  it("gives the same events over Durable Object storage under the HeraTest clock", async () => {
    const program = (storage: DoStorage) =>
      Effect.gen(function* () {
        const at = { ms: yield* setClock(1_760_000_000_000) };
        const twin = makeCardIssuerTwin({ storage, seed: 5, now: () => at.ms });
        for (let index = 0; index < 12; index += 1) {
          const { request, latencyMs } = twin.purchase({ id: `p${index}`, cardId: "c", amount: usd(700), merchant: { id: "m", name: "Shop", mcc: "5719" } });
          at.ms = yield* advanceClock(latencyMs);
          twin.respond(request.authorizationId, "00");
        }
        at.ms = yield* advanceClock("10 days");
        return JSON.stringify([twin.webhooks.due(), twin.authorizations()]);
      });
    const durable = await runTest(program(makeSqlDoStorage(makeTestDurableObjectState().state.storage)));
    expect(durable).toBe(await runTest(program(makeMemoryDoStorage())));
    expect(durable).toContain("clearing.posted");
  });
});
