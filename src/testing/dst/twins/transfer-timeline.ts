import type { MoneyRailEvent, MoneyRailFault, MoneyRailTwinOptions, Rail, TransferInput } from "./money-rail.js";
import { type TwinDelay, type TwinDraws, within } from "./shared.js";
import type { TwinOutbox } from "./webhooks.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const STEP_MS: Readonly<Record<Rail, TwinDelay>> = {
  ach: { min: 4 * HOUR_MS, max: 72 * HOUR_MS },
  "virtual-account": { min: MINUTE_MS, max: HOUR_MS },
  usdc: { min: 1_000, max: MINUTE_MS },
};

/** Why each rail gives money back. A `late` one follows settlement; any other takes its place. */
const RETURNS: Readonly<Record<Rail, ReadonlyArray<{ readonly code: string; readonly late: boolean }>>> = {
  ach: [
    { code: "R01", late: false },
    { code: "R02", late: false },
    { code: "R03", late: false },
    { code: "R10", late: true },
  ],
  "virtual-account": [
    { code: "beneficiary-refused", late: false },
    { code: "sender-recalled", late: true },
  ],
  usdc: [{ code: "transaction-reverted", late: false }],
};

/** What happens to a transfer, in order. Decided when it is made, seen as time passes. */
export type Timeline = ReadonlyArray<Pick<MoneyRailEvent, "status" | "returnCode" | "occurredAtMs">>;

export interface BookTransfer {
  readonly id: string;
  readonly input: TransferInput;
  readonly draws: TwinDraws<MoneyRailFault>;
  readonly outbox: TwinOutbox<MoneyRailEvent>;
  readonly now: number;
  readonly timing: MoneyRailTwinOptions["timing"];
}

/** Decides a transfer's whole life and books its webhooks: each on time, late, out of order or twice. */
export function bookTransfer({ id, input: { rail, amount }, draws, outbox, now, timing }: BookTransfer): Timeline {
  const draw = draws.random("timeline", id);
  const step = timing?.stepMs?.[rail] ?? STEP_MS[rail];
  const returned = draws.strikes("return", id) ? draws.random("return-code", id).pick(RETURNS[rail]) : undefined;
  const statuses: ReadonlyArray<MoneyRailEvent["status"]> =
    returned === undefined ? ["processing", "settled"] : returned.late ? ["processing", "settled", "returned"] : ["processing", "returned"];

  let at = now;
  const timeline = statuses.map((status) => ({
    status,
    ...(status === "returned" && returned !== undefined ? { returnCode: returned.code } : {}),
    occurredAtMs: (at += within(draw, step)),
  }));

  const latency = timing?.webhookLatencyMs ?? { min: 10, max: 2_000 };
  const dueAtMs = timeline.map(({ occurredAtMs }) => occurredAtMs + within(draw, latency));
  const late = draws.random("late", id);
  if (draws.strikes("delayed-webhook", id)) dueAtMs[late.int(0, dueAtMs.length - 1)]! += late.int(HOUR_MS, 24 * HOUR_MS);
  if (draws.strikes("reordered-webhook", id)) {
    // The earlier of the last two events now comes after the later one.
    const last = dueAtMs.length - 1;
    dueAtMs[last - 1] = Math.max(dueAtMs[last]!, dueAtMs[last - 1]!) + late.int(1, 60_000);
  }
  const events = timeline.map((entry, index): MoneyRailEvent => ({
    type: "transfer.updated",
    id: `evt_${id}_${index + 1}`,
    transferId: id,
    sequence: index + 1,
    amount,
    ...entry,
  }));
  events.forEach((event, index) => outbox.schedule({ deliveryId: `${event.id}.1`, dueAtMs: dueAtMs[index]!, event }));
  if (draws.strikes("duplicate-webhook", id)) {
    const again = draws.random("again", id);
    const index = again.int(0, events.length - 1);
    outbox.schedule({ deliveryId: `${events[index]!.id}.2`, dueAtMs: dueAtMs[index]! + again.int(1, HOUR_MS), event: events[index]! });
  }
  return timeline;
}
