import type { DoStorage } from "../../storage.js";
import type { DstContext, DstSuite, DstSuspend } from "../../types.js";
import { resolve } from "./closing.js";
import { submit } from "./filing.js";
import { checks, settledChecks } from "./invariants.js";
import { type LifecycleFunnel, makeLifecycleFunnel } from "./lifecycle.js";
import {
  type ExternalWebhookLifecycleMessage,
  type ExternalWebhookLifecycleMode,
  type LifecycleBugs,
  type LifecycleEnv,
  type LifecycleMessageOf,
  MODE_BUGS,
} from "./model.js";
import { type LifecycleObject, openObject } from "./object.js";
import { receiveWebhooks } from "./webhooks.js";
import { externalWebhookLifecycleWorkload } from "./workload.js";

export interface ExternalWebhookLifecycleSuiteOptions {
  readonly mode: ExternalWebhookLifecycleMode;
  /** The defects to plant. Default: those of `mode`. */
  readonly bugs?: LifecycleBugs | undefined;
  /** How lifecycle rows are written. Pass one built on `HeraStateMachine.define(ENTITY_LIFECYCLE)` to test the real one. */
  readonly funnel?: ((storage: DoStorage) => LifecycleFunnel) | undefined;
  /** Each node's storage (default in memory). */
  readonly storage?: ((node: string) => DoStorage) | undefined;
}

/** A change made outside: the object hears of it only by webhook. */
function* edit({ tracker, now }: LifecycleObject, { target, change }: LifecycleMessageOf<"edit">): Generator<DstSuspend, string, unknown> {
  yield;
  const { entities } = tracker.list({ first: Number.MAX_SAFE_INTEGER });
  const entity = entities[target % Math.max(1, entities.length)];
  if (entity === undefined) return "nothing-to-edit";
  tracker.edit(entity.id, change === "title" ? { title: `edited at ${now()}` } : { state: change === "close" ? "completed" : "open" });
  return change;
}

function* handle(context: DstContext<undefined>, env: LifecycleEnv, message: ExternalWebhookLifecycleMessage): Generator<DstSuspend, string, unknown> {
  const object = openObject(context, env, message);
  const answer = yield* message.op === "submit" ? submit(object, message) : message.op === "resolve" ? resolve(object, message) : edit(object, message);
  yield* receiveWebhooks(object);
  return answer;
}

/**
 * A Durable Object that files items into entities a third party owns, hands an entity to an agent, and closes
 * it there. The third party answers 503 or not at all, runs on another clock, and sends webhooks that are late,
 * repeated, untimed and out of order, among them echoes of the object's own changes. The kernel's clock skew
 * is off: the third party's `doClockOffsetMs` is the one difference between the clocks.
 */
export function externalWebhookLifecycleSuite(options: ExternalWebhookLifecycleSuiteOptions): DstSuite<ExternalWebhookLifecycleMessage, undefined, string> {
  let trueNow = 0;
  const env: LifecycleEnv = { bugs: options.bugs ?? MODE_BUGS[options.mode], now: () => trueNow, funnel: options.funnel ?? makeLifecycleFunnel };
  return {
    name: `external-webhook-lifecycle/${options.mode}`,
    generate: externalWebhookLifecycleWorkload,
    boot: () => undefined,
    storage: options.storage,
    onClock: (nowMs) => {
      trueNow = nowMs;
    },
    handle: (context, message) => handle(context, env, message),
    invariants: checks(env),
    settled: settledChecks(env),
    faults: { kinds: ["delay", "reorder", "duplicate", "timeout-after-mutation", "crash"] },
  };
}
