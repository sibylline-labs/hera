import type { DoStorage, DstContext, DstSuite, DstSuspend } from "../../src/testing/dst/index.js";
import { type CardIssuerEvent, makeCardIssuerTwin, makeMoneyRailTwin, type MoneyRailEvent, type TwinWebhooks } from "../../src/testing/dst/twins/index.js";

export type RailBug =
  /** Dedupes clearings on the event, so a second presentment of one clearing is captured again. */
  | "captures-every-presentment"
  /** Keeps a hold the network gave up on. */
  | "ignores-timeouts"
  /** Sends transfers without an idempotency key and sends again on no answer. */
  | "sends-unkeyed"
  /** Takes the last webhook to arrive as the newest. */
  | "ignores-sequence";

export type RailMessage = { readonly op: "buy" | "send"; readonly id: string; readonly amount: number; readonly twinSeed: number };

interface CardEntry {
  readonly state: "held" | "captured" | "released";
  readonly captured: number;
}

const usd = (amount: number) => ({ amount, currency: "USD" });

/** A small ledger between a card issuer and a money rail. With no bug it agrees with both once every webhook is in. */
export function railSuite(bug?: RailBug): DstSuite<RailMessage> {
  let trueNow = 0;
  const now = () => trueNow;
  const issuerOn = (storage: DoStorage, seed: number) => makeCardIssuerTwin({ storage, seed, now });
  const railOn = (storage: DoStorage, seed: number) => makeMoneyRailTwin({ storage, seed, now });

  const onCard = (storage: DoStorage, event: CardIssuerEvent): void => {
    const key = `card:${event.authorizationId}`;
    const entry = storage.get<CardEntry>(key);
    if (entry === undefined) return;
    if (event.type === "authorization.reversed") {
      if (bug === "ignores-timeouts" && event.reason === "response-timeout") return;
      storage.put(key, { ...entry, state: "released" });
      return;
    }
    const seen = `seen:${bug === "captures-every-presentment" ? event.id : event.clearingRef}`;
    if (storage.get(seen) !== undefined) return;
    storage.put(seen, true);
    storage.put(key, { state: "captured", captured: entry.captured + event.amount.amount });
  };
  const onTransfer = (storage: DoStorage, event: MoneyRailEvent): void => {
    const key = `status:${event.transferId}`;
    const known = storage.get<{ readonly sequence: number }>(key);
    if (bug !== "ignores-sequence" && known !== undefined && known.sequence >= event.sequence) return;
    storage.put(key, { sequence: event.sequence, status: event.status });
  };

  /** Sleeps to each due webhook, applies it, then acknowledges it a yield later. */
  function* drain<Event>(webhooks: TwinWebhooks<Event>, apply: (event: Event) => void): Generator<DstSuspend, void, unknown> {
    for (let next = webhooks.nextDueAtMs(); next !== undefined; next = webhooks.nextDueAtMs()) {
      yield Math.max(0, next - trueNow);
      for (const { deliveryId, event } of webhooks.due()) {
        apply(event);
        yield;
        webhooks.acknowledge(deliveryId);
      }
    }
  }

  function* buy({ storage, peer }: DstContext<undefined>, { id, amount, twinSeed }: RailMessage): Generator<DstSuspend, string, unknown> {
    const issuer = issuerOn(peer("issuer").storage, twinSeed);
    const { request, latencyMs } = issuer.purchase({ id, cardId: "card_1", amount: usd(amount), merchant: { id: "m_1", name: "Lantern Shop", mcc: "5719" } });
    yield latencyMs;
    const key = `card:${request.authorizationId}`;
    if (storage.get(key) === undefined) storage.put(key, { state: "held", captured: 0 } satisfies CardEntry);
    yield;
    issuer.respond(request.authorizationId, "00");
    yield* drain(issuer.webhooks, (event) => onCard(storage, event));
    return "done";
  }

  function* send({ storage, peer }: DstContext<undefined>, { id, amount, twinSeed }: RailMessage): Generator<DstSuspend, string, unknown> {
    const rail = railOn(peer("rail").storage, twinSeed);
    const idempotencyKey = bug === "sends-unkeyed" ? undefined : id;
    for (;;) {
      const answer = rail.createTransfer({ idempotencyKey, rail: "ach", direction: "credit", account: id, amount: usd(amount) });
      yield;
      if (answer.status !== "no-answer" || (idempotencyKey !== undefined && rail.findTransfer(idempotencyKey) !== undefined)) break;
    }
    yield* drain(rail.webhooks, (event) => onTransfer(storage, event));
    return "done";
  }

  return {
    name: `rail-ledger/${bug ?? "hardened"}`,
    generate: (random) => {
      const twinSeed = random.int(0, 0xffff_ffff);
      return Array.from({ length: 8 }, (_, index) => ({
        actor: "customer",
        message: { op: random.pick(["buy", "send"] as const), id: `i${index}`, amount: random.int(1, 50_000), twinSeed },
      }));
    },
    boot: () => undefined,
    handle: (context, message) => (message.op === "buy" ? buy(context, message) : send(context, message)),
    onClock: (nowMs) => {
      trueNow = nowMs;
    },
    invariants: {
      "one-transfer-per-intent": ({ node }) => {
        const accounts = railOn(node("rail").storage, 0).transfers().map(({ account }) => account);
        return new Set(accounts).size === accounts.length || "one intent moved money twice";
      },
    },
    settled: {
      "cards-agree-with-the-network": ({ node }) => {
        for (const { authorizationId, status, clearedAmount } of issuerOn(node("issuer").storage, 0).authorizations()) {
          const entry = node().storage.get<CardEntry>(`card:${authorizationId}`);
          const agrees = entry?.state === (status === "cleared" ? "captured" : "released") && entry.captured === clearedAmount;
          if (!agrees) return `${authorizationId} is ${status} for ${clearedAmount}, the ledger says ${JSON.stringify(entry)}`;
        }
        return true;
      },
      "transfers-agree-with-the-rail": ({ node }) => {
        for (const { id, status } of railOn(node("rail").storage, 0).transfers()) {
          const known = node().storage.get<{ readonly status: string }>(`status:${id}`);
          if (known?.status !== status) return `${id} is ${status}, the ledger says ${known?.status}`;
        }
        return true;
      },
    },
  };
}
