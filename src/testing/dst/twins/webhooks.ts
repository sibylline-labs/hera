import type { DoStorage } from "../storage.js";

/** One attempt to hand an event over. Two deliveries of one event share `event.id`. */
export interface TwinDelivery<Event> {
  readonly deliveryId: string;
  readonly dueAtMs: number;
  readonly event: Event;
}

/** The receiving side of a twin's webhooks. */
export interface TwinWebhooks<Event> {
  /** Deliveries that have fallen due and are not acknowledged, by due time. An unacknowledged one is offered again on the next call. */
  readonly due: () => ReadonlyArray<TwinDelivery<Event>>;
  /** Ends a delivery, as a 2xx answer does. */
  readonly acknowledge: (deliveryId: string) => void;
  /** When the next delivery falls due (in the past for one already waiting), or `undefined` when none is left. */
  readonly nextDueAtMs: () => number | undefined;
}

export interface TwinOutbox<Event> extends TwinWebhooks<Event> {
  readonly schedule: (delivery: TwinDelivery<Event>) => void;
}

/** Webhooks a twin owes. The key starts with the due time, so storage order is delivery order. */
export function makeTwinOutbox<Event>(storage: DoStorage, prefix: string, now: () => number): TwinOutbox<Event> {
  const byDue = `${prefix}:webhook:`;
  const byId = `${prefix}:delivery:`;
  const waiting = () => storage.list<TwinDelivery<Event>>(byDue).map(([, delivery]) => delivery);
  return {
    schedule: (delivery) => {
      const key = `${byDue}${String(delivery.dueAtMs).padStart(16, "0")}:${delivery.deliveryId}`;
      storage.put(key, delivery);
      storage.put(`${byId}${delivery.deliveryId}`, key);
    },
    due: () => {
      const at = now();
      return waiting().filter(({ dueAtMs }) => dueAtMs <= at);
    },
    acknowledge: (deliveryId) => {
      const key = storage.get<string>(`${byId}${deliveryId}`);
      if (key === undefined) return;
      storage.delete(key);
      storage.delete(`${byId}${deliveryId}`);
    },
    nextDueAtMs: () => waiting()[0]?.dueAtMs,
  };
}
