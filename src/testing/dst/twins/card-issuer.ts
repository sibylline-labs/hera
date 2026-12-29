import { isPayable, makeTwinDraws, type Money, type TwinDelay, type TwinOptions, within } from "./shared.js";
import { makeTwinOutbox, type TwinWebhooks } from "./webhooks.js";

export type CardIssuerFault =
  /** The authorization request spends most or all of the response window in transit. */
  | "slow-request"
  /** The program's decision never reaches the network, which declines the purchase and reverses it later. */
  | "timeout-after-approve"
  /** The merchant captures less than it authorized, once. The rest is released. */
  | "partial-capture"
  /** The merchant voids the purchase: a reversal comes and no clearing does. */
  | "reversal"
  /** The acquirer presents the same clearing twice, as two events with one `clearingRef`. */
  | "duplicate-clearing"
  /** The clearing carries another merchant category than the authorization did. */
  | "mcc-mismatch";

export interface CardPurchase {
  /** The cardholder's purchase. The same id is the same purchase. */
  readonly id: string;
  readonly cardId: string;
  readonly amount: Money;
  readonly merchant: { readonly id: string; readonly name: string; readonly mcc: string };
}

/** ISO 8583 `0100`: the network asks the program, just in time, whether to approve. */
export interface CardAuthorizationRequest extends Omit<CardPurchase, "id"> {
  readonly mti: "0100";
  readonly authorizationId: string;
  /** Field 11 and field 37: how the network itself names the message. */
  readonly stan: string;
  readonly rrn: string;
  readonly transmittedAtMs: number;
  /** A decision that arrives after this instant is a decline to the network. */
  readonly respondByMs: number;
}

/** Field 39: `00` approves, any other code declines. */
export type CardResponseCode = "00" | "05" | "51" | "54" | "57" | "61" | "91";

export type CardIssuerEvent =
  | {
      /** ISO 8583 `0420`. `response-timeout` also follows a decision the network never saw. */
      readonly type: "authorization.reversed";
      readonly mti: "0420";
      readonly id: string;
      readonly authorizationId: string;
      readonly amount: Money;
      readonly reason: "response-timeout" | "merchant-void";
    }
  | {
      /** ISO 8583 `0220`: the one capture of an authorization. What it leaves uncaptured is released. */
      readonly type: "clearing.posted";
      readonly mti: "0220";
      readonly id: string;
      readonly authorizationId: string;
      /** The acquirer's reference: the same on every presentment of one clearing. */
      readonly clearingRef: string;
      readonly amount: Money;
      readonly mcc: string;
    };

/** The network's own record: what an adapter reads to reconcile, and what an invariant compares a ledger with. */
export interface CardAuthorization {
  readonly authorizationId: string;
  readonly cardId: string;
  readonly amount: Money;
  readonly status: "pending" | "approved" | "declined" | "reversed" | "cleared";
  /** What the merchant was paid: 0 until the clearing posts. */
  readonly clearedAmount: number;
}

export interface CardIssuerTwinOptions extends TwinOptions<CardIssuerFault> {
  readonly timing?: {
    /** How long the network waits for a decision. Default 2 s. */
    readonly responseWindowMs?: number | undefined;
    /** Transit of an authorization request. Default 5 to 60 ms. */
    readonly requestLatencyMs?: TwinDelay | undefined;
    /** From an approval to its clearing or void. Default 1 to 72 hours. */
    readonly clearingDelayMs?: TwinDelay | undefined;
    /** From a missed decision to its reversal. Default 1 to 60 s. */
    readonly reversalDelayMs?: TwinDelay | undefined;
  } | undefined;
}

export interface CardIssuerTwin {
  /** A cardholder pays. Answers the webhook the program receives and how long it was in transit: sleep that long before you handle it. */
  readonly purchase: (purchase: CardPurchase) => { readonly request: CardAuthorizationRequest; readonly latencyMs: number };
  /**
   * The program's answer. It returns nothing, as an HTTP response does: the program is not told whether the
   * network got it in time. The first answer in time stands.
   */
  readonly respond: (authorizationId: string, responseCode: CardResponseCode) => void;
  readonly authorization: (authorizationId: string) => CardAuthorization | undefined;
  readonly authorizations: () => ReadonlyArray<CardAuthorization>;
  readonly webhooks: TwinWebhooks<CardIssuerEvent>;
}

interface AuthorizationRow {
  readonly request: CardAuthorizationRequest;
  readonly latencyMs: number;
  readonly decided?: "approved" | "declined" | undefined;
  /** How an approved purchase ends, and when. */
  readonly ending?: { readonly atMs: number; readonly clearedAmount: number | null } | undefined;
}

const HOUR_MS = 3_600_000;
const OTHER_MCCS = ["5999", "6051", "7995", "4829"];

/** A card issuer and its network, as the program that owns the cards sees them. */
export function makeCardIssuerTwin(options: CardIssuerTwinOptions): CardIssuerTwin {
  const { storage, now, timing } = options;
  const { random, strikes } = makeTwinDraws(options);
  const outbox = makeTwinOutbox<CardIssuerEvent>(storage, "issuer", now);
  const responseWindowMs = timing?.responseWindowMs ?? 2_000;
  const keyOf = (authorizationId: string) => `issuer:authorization:${authorizationId}`;
  const timeoutOf = (authorizationId: string) => `rev_timeout_${authorizationId}`;

  const recordOf = ({ request, decided, ending }: AuthorizationRow): CardAuthorization => {
    const at = now();
    const { authorizationId, cardId, amount, respondByMs } = request;
    const ended = ending !== undefined && ending.atMs <= at;
    const undecided = at > respondByMs ? "reversed" : "pending";
    const status = !ended ? (decided ?? undecided) : ending.clearedAmount === null ? "reversed" : "cleared";
    return { authorizationId, cardId, amount, status, clearedAmount: ended ? (ending.clearedAmount ?? 0) : 0 };
  };

  /** Books what follows an approval: a void, or a clearing that may come twice. */
  const settle = ({ authorizationId, amount, merchant }: CardAuthorizationRequest): AuthorizationRow["ending"] => {
    const draw = random("ending", authorizationId);
    const atMs = now() + within(draw, timing?.clearingDelayMs ?? { min: HOUR_MS, max: 72 * HOUR_MS });
    if (strikes("reversal", authorizationId)) {
      const id = `rev_void_${authorizationId}`;
      outbox.schedule({
        deliveryId: id,
        dueAtMs: atMs,
        event: { type: "authorization.reversed", mti: "0420", id, authorizationId, amount, reason: "merchant-void" },
      });
      return { atMs, clearedAmount: null };
    }
    const partial = amount.amount > 1 && strikes("partial-capture", authorizationId);
    const clearedAmount = partial ? draw.int(1, amount.amount - 1) : amount.amount;
    const mismatched = OTHER_MCCS.filter((mcc) => mcc !== merchant.mcc);
    const mcc = strikes("mcc-mismatch", authorizationId) ? random("mcc", authorizationId).pick(mismatched) : merchant.mcc;
    const presentments = strikes("duplicate-clearing", authorizationId) ? [0, random("duplicate", authorizationId).int(1, HOUR_MS)] : [0];
    presentments.forEach((laterMs, index) => {
      const id = `clr_${authorizationId}_${index + 1}`;
      outbox.schedule({
        deliveryId: id,
        dueAtMs: atMs + laterMs,
        event: {
          type: "clearing.posted",
          mti: "0220",
          id,
          authorizationId,
          clearingRef: `arn_${authorizationId}`,
          amount: { amount: clearedAmount, currency: amount.currency },
          mcc,
        },
      });
    });
    return { atMs, clearedAmount };
  };

  return {
    purchase: ({ id, cardId, amount, merchant }) => {
      const authorizationId = `auth_${id}`;
      const known = storage.get<AuthorizationRow>(keyOf(authorizationId));
      if (known !== undefined) return { request: known.request, latencyMs: known.latencyMs };
      if (!isPayable(amount)) throw new Error(`CardIssuerTwin: purchase ${id} needs a whole, positive amount, got ${amount.amount}`);
      const draw = random("request", authorizationId);
      const latencyMs = strikes("slow-request", authorizationId)
        ? draw.int(Math.floor(responseWindowMs * 0.75), Math.ceil(responseWindowMs * 1.25))
        : within(draw, timing?.requestLatencyMs ?? { min: 5, max: 60 });
      const transmittedAtMs = now();
      const request: CardAuthorizationRequest = {
        mti: "0100",
        authorizationId,
        cardId,
        amount,
        merchant,
        stan: String(draw.int(1, 999_999)).padStart(6, "0"),
        rrn: String(draw.int(1, 999_999_999)).padStart(12, "0"),
        transmittedAtMs,
        respondByMs: transmittedAtMs + responseWindowMs,
      };
      storage.put(keyOf(authorizationId), { request, latencyMs } satisfies AuthorizationRow);
      // Booked now and withdrawn by a decision in time, so no answer, a late one and a lost one end alike.
      outbox.schedule({
        deliveryId: timeoutOf(authorizationId),
        dueAtMs: request.respondByMs + within(draw, timing?.reversalDelayMs ?? { min: 1_000, max: 60_000 }),
        event: { type: "authorization.reversed", mti: "0420", id: timeoutOf(authorizationId), authorizationId, amount, reason: "response-timeout" },
      });
      return { request, latencyMs };
    },
    respond: (authorizationId, responseCode) => {
      const row = storage.get<AuthorizationRow>(keyOf(authorizationId));
      if (row === undefined) throw new Error(`CardIssuerTwin: no authorization ${authorizationId}`);
      if (row.decided !== undefined || now() > row.request.respondByMs) return;
      const approved = responseCode === "00";
      if (approved && strikes("timeout-after-approve", authorizationId)) return;
      outbox.acknowledge(timeoutOf(authorizationId));
      const decision = approved ? { decided: "approved" as const, ending: settle(row.request) } : { decided: "declined" as const };
      storage.put(keyOf(authorizationId), { ...row, ...decision } satisfies AuthorizationRow);
    },
    authorization: (authorizationId) => {
      const row = storage.get<AuthorizationRow>(keyOf(authorizationId));
      return row && recordOf(row);
    },
    authorizations: () => storage.list<AuthorizationRow>(keyOf("")).map(([, row]) => recordOf(row)),
    webhooks: { due: outbox.due, acknowledge: outbox.acknowledge, nextDueAtMs: outbox.nextDueAtMs },
  };
}
