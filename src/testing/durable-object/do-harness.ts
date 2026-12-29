import type * as Duration from "effect/Duration";
import type { OrgId } from "../../core/schema/index.js";
import {
  HeraDurableObjectBase,
  type HeraOutboxRecord,
  type HeraStateOutboxRecord,
  type HeraTenantDurableObjectOptions,
  TenantDurableObject,
} from "../../server/durable-object/index.js";
import { SAMPLE_IDS } from "../fixtures/sample-ids.js";
import {
  broadcastClockAdvance,
  broadcastClockSet,
  durationToMillis,
} from "../runner/clock-state.js";
import {
  getLastActiveDoHarness,
  type InternalAnnotatedDoState,
  makeTestDurableObjectState,
  setLastActiveDoHarness,
  type TestDurableObjectHarness,
} from "./do-state-harness.js";
import type { OutboxInspectionTarget } from "./inspect-outbox.js";
import type { NodeSqliteDatabase } from "./sqlite-storage.js";

export interface TriggerAlarmResult {
  readonly outbox: ReadonlyArray<HeraOutboxRecord>;
  readonly nextAlarmAt: number | null;
  readonly domainAlarmAt: number | null;
  readonly scheduledAlarm: number | null;
}

function resolveDoInstanceFromTarget(
  target?: OutboxInspectionTarget,
): HeraDurableObjectBase<Record<string, unknown>, string> {
  const effective = (target ?? getLastActiveDoHarness()) as OutboxInspectionTarget;
  if (effective instanceof HeraDurableObjectBase) {
    return effective;
  }
  if (
    typeof effective === "object" &&
    effective !== null &&
    "instance" in effective &&
    effective.instance instanceof HeraDurableObjectBase
  ) {
    return effective.instance;
  }
  if (
    typeof effective === "object" &&
    effective !== null &&
    "state" in effective
  ) {
    const annotated = (effective as { readonly state: InternalAnnotatedDoState })
      .state;
    if (annotated.__heraDoInstance !== undefined) {
      return annotated.__heraDoInstance;
    }
  }
  const annotatedState = effective as InternalAnnotatedDoState | undefined;
  if (annotatedState?.__heraDoInstance !== undefined) {
    return annotatedState.__heraDoInstance;
  }
  throw new Error(
    "HeraTest.triggerAlarm requires a Hera Durable Object instance or a harness attached to one",
  );
}

/**
 * Triggers `alarm()` on a `TenantDurableObject` or `KeyedDurableObject` (or test harness), optionally advancing or setting
 * the deterministic test clock before firing, and returns updated outbox and alarm state.
 */
export async function triggerAlarm(
  target?: OutboxInspectionTarget,
  advanceOrTimestamp?: Duration.Input,
): Promise<TriggerAlarmResult> {
  const doInstance = resolveDoInstanceFromTarget(target);
  const annotatedState = doInstance.ctx as InternalAnnotatedDoState;
  const harness = annotatedState.__heraHarness;

  if (advanceOrTimestamp !== undefined) {
    if (
      typeof advanceOrTimestamp === "number" &&
      advanceOrTimestamp >= 100_000_000_000
    ) {
      if (harness) {
        harness.setClock(advanceOrTimestamp);
      } else {
        broadcastClockSet(advanceOrTimestamp);
      }
    } else {
      if (harness) {
        harness.advanceClock(advanceOrTimestamp);
      } else {
        broadcastClockAdvance(durationToMillis(advanceOrTimestamp));
      }
    }
  }

  await doInstance.alarm();

  const scheduledAlarm = await doInstance.ctx.storage.getAlarm();
  return {
    outbox: doInstance.getPendingOutboxRecords() as ReadonlyArray<HeraOutboxRecord>,
    nextAlarmAt: doInstance.getNextCompositeAlarmAt(),
    domainAlarmAt: doInstance.getDomainAlarmAt(),
    scheduledAlarm,
  };
}

export interface TestTenantDoHarnessOptions<Env = Record<string, unknown>>
  extends HeraTenantDurableObjectOptions {
  readonly orgId?: OrgId | string | null | undefined;
  readonly env?: Env | undefined;
  readonly seedSql?: string | ReadonlyArray<string> | undefined;
  readonly initialTimeMs?: number | undefined;
  readonly sqliteDb?: NodeSqliteDatabase | undefined;
  readonly onSetAlarm?:
    | ((scheduledTime: number) => Promise<void> | void)
    | undefined;
}

export interface TestTenantDoHarness<
  Do extends TenantDurableObject<any> = TenantDurableObject<
    Record<string, unknown>
  >,
> {
  /**
   * The live object. After `state.abort()`, which `purgeStorage()` ends with, the next read builds a
   * fresh one over the same storage; a reference taken before it is the old object.
   */
  readonly instance: Do;
  /** Same as `instance`. */
  readonly do: Do;
  readonly state: DurableObjectState;
  readonly sqliteDb: NodeSqliteDatabase;
  readonly harness: TestDurableObjectHarness;
  readonly orgId: OrgId;
  readonly nowMs: () => number;
  readonly advanceClock: (duration: Duration.Input) => number;
  readonly setClock: (timestampMs: number) => number;
  readonly inspectOutbox: () => ReadonlyArray<HeraOutboxRecord>;
  readonly inspectStateOutbox: () => ReadonlyArray<HeraStateOutboxRecord>;
  readonly triggerAlarm: (
    advanceOrTimestamp?: Duration.Input,
  ) => Promise<TriggerAlarmResult>;
}

/**
 * Instantiates a `TenantDurableObject` subclass against an in-memory SQLite database
 * with `seedSql`, deterministic clock control, and outbox/alarm inspection helpers.
 */
export function makeTestTenantDoHarness<
  Env = Record<string, unknown>,
  Do extends TenantDurableObject<Env> = TenantDurableObject<Env>,
>(
  DoClass: new (
    ctx: DurableObjectState,
    env: Env,
    options?: HeraTenantDurableObjectOptions,
  ) => Do,
  options?: TestTenantDoHarnessOptions<Env>,
): TestTenantDoHarness<Do> {
  const stateHarness = makeTestDurableObjectState({
    idName:
      options !== undefined && "orgId" in options
        ? options.orgId
        : SAMPLE_IDS.orgId,
    seedSql: options?.seedSql,
    initialTimeMs: options?.initialTimeMs,
    sqliteDb: options?.sqliteDb,
    onSetAlarm: options?.onSetAlarm,
    onAbort: () => {
      live = undefined;
    },
  });

  const env = (options?.env ?? {}) as Env;
  let live: Do | undefined;
  const current = (): Do => {
    if (live === undefined) {
      live = new DoClass(stateHarness.state, env, options);
      stateHarness.sockets.bind(live);
    }
    return live;
  };
  Object.defineProperty(stateHarness.state, "__heraDoInstance", { get: current });
  const { orgId } = current();

  const result: TestTenantDoHarness<Do> = {
    get instance() {
      return current();
    },
    get do() {
      return current();
    },
    state: stateHarness.state,
    sqliteDb: stateHarness.sqliteDb,
    harness: stateHarness,
    orgId,
    nowMs: () => stateHarness.nowMs(),
    advanceClock: (duration: Duration.Input) =>
      stateHarness.advanceClock(duration),
    setClock: (timestampMs: number) => stateHarness.setClock(timestampMs),
    inspectOutbox: () => current().getPendingOutboxRecords(),
    inspectStateOutbox: () => current().getPendingStateOutboxRecords(),
    triggerAlarm: (advanceOrTimestamp?: Duration.Input) =>
      triggerAlarm(current(), advanceOrTimestamp),
  };

  setLastActiveDoHarness(result);
  return result;
}
