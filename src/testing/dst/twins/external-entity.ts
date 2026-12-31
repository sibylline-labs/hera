import { makeTwinCounter, makeTwinDraws, type TwinDelay, type TwinOptions, within } from "./shared.js";
import { makeTwinOutbox, type TwinWebhooks } from "./webhooks.js";

export type ExternalEntityFault =
  /** The caller's change is refused with a 503 and nothing is applied. */
  | "mutation-503"
  /** The caller's change never arrives, and the caller gets no answer. */
  | "lost-request"
  /** The caller's change is applied, and the caller gets no answer. */
  | "lost-reply"
  /** The webhook of the caller's own change comes seconds late, behind changes made after it. */
  | "late-echo"
  /** The webhook of someone else's change comes seconds late. */
  | "late-webhook"
  /** One webhook comes twice with the same event id. */
  | "duplicate-webhook"
  /** One webhook carries no `updatedAtMs`. */
  | "untimed-webhook";

/** A record the third party owns. `state` is one word of the suite's own. */
export interface ExternalEntity {
  readonly id: string;
  readonly state: string;
  readonly title: string;
  /** The third party's clock at the last change. It grows with every change of one entity. */
  readonly updatedAtMs: number;
}

export type ExternalEntityPatch = Partial<Pick<ExternalEntity, "state" | "title">>;

/** A webhook. It has no sequence number: `updatedAtMs` is all there is to order by. */
export interface ExternalEntityEvent {
  readonly type: "entity.updated";
  readonly id: string;
  readonly entityId: string;
  /** The whole record as it stood after the change, whichever field the change was to. */
  readonly state: string;
  readonly title: string;
  readonly updatedAtMs?: number | undefined;
  /** The former value of each field that changed. A title edit names no `state` here. */
  readonly updatedFrom: ExternalEntityPatch;
  /** `self` echoes a change the caller made through `mutate` or `create`. */
  readonly origin: "self" | "other";
}

export type ExternalEntityAnswer =
  | { readonly status: "ok"; readonly entity: ExternalEntity }
  | { readonly status: "not-found" }
  /** A 503: nothing was applied. */
  | { readonly status: "unavailable" }
  /** A timeout: the change was applied or it was not. Send it again, or read the entity back. */
  | { readonly status: "no-answer" };

export interface ExternalEntityPage {
  readonly entities: ReadonlyArray<ExternalEntity>;
  /** Pass it as `after` for the next page. Absent on the last page. */
  readonly next?: string | undefined;
}

export interface ExternalEntityTwinOptions extends TwinOptions<ExternalEntityFault> {
  /** How far the Durable Object's clock is ahead of the third party's (negative: behind). Default 0. */
  readonly doClockOffsetMs?: number | undefined;
  readonly timing?: {
    /** From a change to its webhook. Default 1 to 60 ms. */
    readonly webhookLatencyMs?: TwinDelay | undefined;
    /** The same for a late one. Default 100 ms to 3 s. */
    readonly lateWebhookMs?: TwinDelay | undefined;
  } | undefined;
}

export interface ExternalEntityTwin {
  /** Makes an entity under the caller's id. A repeat answers the first one and changes nothing. */
  readonly create: (input: Pick<ExternalEntity, "id" | "state" | "title">) => ExternalEntity;
  readonly get: (id: string) => ExternalEntity | undefined;
  /** Entities in a state, oldest first, `first` at a time. */
  readonly list: (query: { readonly state?: string | undefined; readonly first: number; readonly after?: string | undefined }) => ExternalEntityPage;
  /** The caller's own change. `operation` names the caller's intent: each repeat of it draws its faults anew. */
  readonly mutate: (operation: string, id: string, patch: ExternalEntityPatch) => ExternalEntityAnswer;
  /** Someone else's change: a person or another tool. It cannot fail, and only the webhook tells the caller. */
  readonly edit: (id: string, patch: ExternalEntityPatch) => ExternalEntity | undefined;
  /** Every version the entity has had, oldest first. A watermark on it may hold only an `updatedAtMs` from here. */
  readonly history: (id: string) => ReadonlyArray<ExternalEntity>;
  /** The Durable Object's clock: the third party's, moved by `doClockOffsetMs`. */
  readonly doNow: () => number;
  readonly webhooks: TwinWebhooks<ExternalEntityEvent>;
}

/**
 * A third party that owns entities a Durable Object works on, as an issue tracker does. It stamps each change
 * on its own clock and tells the object by webhook, its own changes included. A change that changes nothing
 * gets no stamp and no webhook.
 */
export function makeExternalEntityTwin(options: ExternalEntityTwinOptions): ExternalEntityTwin {
  const { storage, now, timing } = options;
  const draws = makeTwinDraws(options);
  const outbox = makeTwinOutbox<ExternalEntityEvent>(storage, "entity", now);
  const count = makeTwinCounter(storage);
  const rowKey = (id: string) => `entity:row:${id}`;
  const history = (id: string): ReadonlyArray<ExternalEntity> => storage.get<ReadonlyArray<ExternalEntity>>(rowKey(id)) ?? [];
  const read = (id: string): ExternalEntity | undefined => history(id).at(-1);

  const announce = (entity: ExternalEntity, updatedFrom: ExternalEntityPatch, origin: ExternalEntityEvent["origin"]): void => {
    // Named by its stamp, not by a count, so dropping an earlier change leaves the draws of this one alone.
    const id = `evt_${entity.id}_${entity.updatedAtMs}`;
    const late = draws.strikes(origin === "self" ? "late-echo" : "late-webhook", id);
    const delay = late ? (timing?.lateWebhookMs ?? { min: 100, max: 3_000 }) : (timing?.webhookLatencyMs ?? { min: 1, max: 60 });
    const event: ExternalEntityEvent = {
      type: "entity.updated",
      id,
      entityId: entity.id,
      state: entity.state,
      title: entity.title,
      ...(draws.strikes("untimed-webhook", id) ? {} : { updatedAtMs: entity.updatedAtMs }),
      updatedFrom,
      origin,
    };
    const dueAtMs = now() + within(draws.random("webhook", id), delay);
    outbox.schedule({ deliveryId: `${id}#1`, dueAtMs, event });
    if (draws.strikes("duplicate-webhook", id)) {
      outbox.schedule({ deliveryId: `${id}#2`, dueAtMs: dueAtMs + within(draws.random("duplicate", id), delay), event });
    }
  };

  const apply = (id: string, patch: ExternalEntityPatch, origin: ExternalEntityEvent["origin"]): ExternalEntity | undefined => {
    const entity = read(id);
    if (entity === undefined) return undefined;
    const updatedFrom: ExternalEntityPatch = {
      ...(patch.state === undefined || patch.state === entity.state ? {} : { state: entity.state }),
      ...(patch.title === undefined || patch.title === entity.title ? {} : { title: entity.title }),
    };
    if (Object.keys(updatedFrom).length === 0) return entity;
    const next: ExternalEntity = {
      id,
      state: patch.state ?? entity.state,
      title: patch.title ?? entity.title,
      updatedAtMs: Math.max(now(), entity.updatedAtMs + 1),
    };
    storage.put(rowKey(id), [...history(id), next]);
    announce(next, updatedFrom, origin);
    return next;
  };

  return {
    create: ({ id, state, title }) => {
      const known = read(id);
      if (known !== undefined) return known;
      const entity: ExternalEntity = { id, state, title, updatedAtMs: now() };
      storage.put(rowKey(id), [entity]);
      storage.put(`entity:order:${String(count("entity:created")).padStart(8, "0")}`, id);
      announce(entity, {}, "self");
      return entity;
    },
    get: read,
    list: ({ state, first, after }) => {
      const ids = storage.list<string>("entity:order:").map(([, id]) => id);
      if (after !== undefined && !ids.includes(after)) throw new Error(`ExternalEntityTwin: no entity ${after} to list after`);
      const rest = ids
        .slice(after === undefined ? 0 : ids.indexOf(after) + 1)
        .map((id) => read(id)!)
        .filter((entity) => state === undefined || entity.state === state);
      const entities = rest.slice(0, first);
      return { entities, ...(rest.length > entities.length ? { next: entities.at(-1)?.id } : {}) };
    },
    mutate: (operation, id, patch) => {
      const attempt = `${operation}#${count(`entity:attempts:${operation}`)}`;
      if (draws.strikes("mutation-503", attempt)) return { status: "unavailable" };
      if (draws.strikes("lost-request", attempt)) return { status: "no-answer" };
      const entity = apply(id, patch, "self");
      if (draws.strikes("lost-reply", attempt)) return { status: "no-answer" };
      return entity === undefined ? { status: "not-found" } : { status: "ok", entity };
    },
    edit: (id, patch) => apply(id, patch, "other"),
    history,
    doNow: () => now() + (options.doClockOffsetMs ?? 0),
    webhooks: { due: outbox.due, acknowledge: outbox.acknowledge, nextDueAtMs: outbox.nextDueAtMs },
  };
}
