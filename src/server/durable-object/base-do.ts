import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { createHeraLogger, type HeraLogger } from "../../core/logger/index.js"
import type { OrgId, RequestId } from "../../core/schema/index.js"
import { type AlarmDriver, StorageAlarmDriver } from "./alarm-driver.js"
import { createHold } from "./hold.js"
import { createJobScheduler } from "./jobs/scheduler.js"
import type { HeraJobRegistry, HeraJobScheduler } from "./jobs/types.js"
import {
  createStorageInitializer,
  guardInitAfterPurge,
  guardInitDuringAlarm,
  type HeraStorageInitializer,
} from "./migrations/lazy-init.js"
import { readAppliedMigrations } from "./migrations/runner.js"
import { createOperations } from "./operations/operations.js"
import type { HeraOperationRegistry, HeraOperations } from "./operations/types.js"
import { type AlarmRunner, type ArmNext, createAlarmRunner } from "./outbox/alarm-runner.js"
import { cancelDomainAlarmEffect, computeCompositeAlarmAt, scheduleDomainAlarmEffect } from "./outbox/alarm-slot.js"
import { runCompositeAlarmEffect } from "./outbox/composite-alarm.js"
import { readDeadLetteredOutboxRecords, replayDeadLetteredOutboxRecords } from "./outbox/dead-letter.js"
import { deliverToDefaultQueueSink, drainOutboxBatchEffect } from "./outbox/drainer.js"
import { type HeraOutboxSettings, resolveAlarmSettings, resolveOutboxSettings } from "./outbox/options.js"
import { createStateOutbox, type StateOutbox } from "./outbox/state-outbox.js"
import type { HeraStateOutboxRecord, HeraStateOutboxSinkResult } from "./outbox/state-types.js"
import { runAlarmInvocation } from "./alarm-telemetry.js"
import type { HeraTelemetry, HeraTelemetryHook } from "../../core/telemetry/types.js"
import { type HeraDoorWithin, runDoor, runDoorSync } from "./door.js"
import { createDoorStorage, type DoorStorage, type HeraDoorStorage } from "./door-storage.js"
import type { HeraOutboxDeadLetter, HeraOutboxSinkResult } from "./outbox/types.js"
import { enqueueOutboxRecord, readDomainAlarmAt, readNextOutboxRetryAt, readPendingOutboxRecords } from "./outbox/store.js"
import { type BeforePurgeResult, createDurableObjectPurger, type DurableObjectPurger } from "./purge.js"
import { createSqlCostMeter, type MeteredSql, meteredSql } from "./sql/sql-cost.js"
import { createHeraSqlClient } from "./sql/sync-tx.js"
import { guardDurableObjectEntries } from "../worker/durable-object-entries.js"
import type {
  HeraAppliedMigration,
  HeraKeyedSqlClient,
  HeraMigration,
  HeraOutboxDrainResult,
  HeraOutboxRecord,
  HeraSqlError,
  HeraTenantDurableObjectOptions,
  OutboxDeliverySink,
  SyncEffect,
} from "./types.js"

/** Who a Hera Durable Object is: its decoded key, its `OrgId` on a tenant, and what its logs carry. */
export interface HeraDurableObjectIdentity<Key extends string> {
  readonly key: Key
  readonly orgId?: OrgId | undefined
  readonly logFields: Readonly<Record<string, unknown>>
}

/**
 * The spine shared by `KeyedDurableObject` and `TenantDurableObject`: lazy migrations,
 * `this.db`/`SyncTx`, logger, outbox, named jobs and the one composite alarm. It has no `configure`,
 * so each subclass keeps its own without a static-side clash.
 *
 * Extends `DurableObject` from `cloudflare:workers` because workerd exposes Workers RPC only on a
 * class declared that way.
 */
export abstract class HeraDurableObjectBase<
  Env = Record<string, unknown>,
  Key extends string = string,
> extends DurableObject<Env> {
  // Set by the `DurableObject` constructor; redeclared to make them public and readonly.
  declare readonly ctx: DurableObjectState<{}>
  declare readonly env: Env
  readonly key: Key
  readonly service: string
  readonly db: HeraKeyedSqlClient<Key>
  readonly logger: HeraLogger
  /** Named jobs on this object's alarm; narrow with `declare readonly jobs: HeraJobScheduler<...>`. */
  readonly jobs: HeraJobScheduler<string>
  /** Results and purge of this object's durable operations; narrow with `declare readonly operations: HeraOperations<...>`. */
  readonly operations: HeraOperations

  protected readonly now: () => number
  /** Raw `ctx.storage.sql`, sampled on the meter `this.db` uses; for SQL that must not initialise Hera's storage. */
  protected readonly meteredSql: MeteredSql
  protected readonly outbox: HeraOutboxSettings
  protected readonly alarmErrorBackoffMs: number
  protected readonly logFields: Readonly<Record<string, unknown>>
  protected activeRequestId: RequestId | undefined
  private readonly customOutboxSink: OutboxDeliverySink<any> | undefined
  private readonly stateOutbox: StateOutbox
  private readonly storageInit: HeraStorageInitializer
  private readonly doorStorage: DoorStorage
  private readonly purger: DurableObjectPurger
  private readonly inAlarmPass = createHold()
  private readonly alarmRunner: AlarmRunner
  private readonly runDueWork: ReturnType<typeof createJobScheduler>["runDueJobs"]

  protected constructor(
    ctx: DurableObjectState,
    env: Env,
    options: HeraTenantDurableObjectOptions | undefined,
    resolveIdentity: (rawName: string | undefined) => HeraDurableObjectIdentity<Key>
  ) {
    super(ctx, env)
    const stateTestNow = (ctx as { readonly __heraTestNow?: (() => number) | undefined })?.__heraTestNow
    this.now = options?.now ?? stateTestNow ?? (() => Date.now())
    this.service = options?.service ?? this.constructor.name ?? "hera-do"
    this.outbox = resolveOutboxSettings(options)
    const alarmSettings = resolveAlarmSettings(options)
    this.alarmErrorBackoffMs = alarmSettings.errorBackoffMs
    this.customOutboxSink = options?.deliverOutboxBatch
    const identity = resolveIdentity(this.ctx?.id?.name)
    const logger = options?.logger ?? createHeraLogger({ service: this.service, sink: options?.sink })
    this.logger = identity.orgId === undefined ? logger : logger.child({ orgId: identity.orgId })
    this.key = identity.key
    this.logFields = identity.logFields
    this.purger = createDurableObjectPurger({
      ctx: this.ctx, logger: this.logger, logFields: { ...this.logFields, service: this.service }, driver: () => this.alarmRunner.slot.driver(),
      cancelTimers: () => this.alarmRunner.cancelTimers(), beforePurge: () => this.beforePurge(), afterPurge: () => this.afterPurge(),
    })
    const statics = this.constructor as unknown as { readonly migrations?: ReadonlyArray<HeraMigration>; readonly jobs?: HeraJobRegistry; readonly operations?: HeraOperationRegistry }
    const init = createStorageInitializer({ ctx: this.ctx, now: this.now, site: this, migrations: options?.migrations ?? statics.migrations ?? [], legacyLedger: options?.legacyMigrationLedger })
    this.doorStorage = createDoorStorage({ init, creation: options?.storageCreation, isPurged: this.purger.isPurged })
    this.storageInit = guardInitAfterPurge(guardInitDuringAlarm(this.doorStorage.init, this.inAlarmPass.held), this.purger.isPurged)
    this.alarmRunner = createAlarmRunner({
      storage: this.ctx.storage,
      now: this.now,
      ordering: this.outbox.ordering,
      settings: alarmSettings,
      createDriver: () => this.createAlarmDriver(),
      isInitialized: this.storageInit.isInitialized,
      isSealed: () => this.isPurging() || this.isPurged(),
      runPass: (arm) => this.runAlarmPass(this.now(), arm),
      logger: this.logger,
      logFields: this.logFields,
      service: this.service,
    })
    const syncAlarmSlot = this.alarmRunner.sync
    const meter = createSqlCostMeter(this.logger, options?.sqlCost, { env: this.env, now: this.now })
    this.meteredSql = meteredSql(this.ctx.storage, meter)
    this.stateOutbox = createStateOutbox({
      storage: this.ctx.storage, now: this.now, options, logger: this.logger, logFields: this.logFields,
      context: { env: this.env, orgId: this.key, logger: this.logger }, isInitialized: this.storageInit.isInitialized,
      getActiveRequestId: () => this.activeRequestId, deliverBatch: (batch) => this.deliverStateOutboxBatch(batch),
    })
    const dueWork = { storage: this.ctx.storage, now: this.now, self: () => this, isInitialized: this.storageInit.isInitialized,
      concurrency: alarmSettings.jobConcurrency, logger: this.logger, logFields: { ...this.logFields, service: this.service } }
    const operations = createOperations({ ...dueWork, registry: statics.operations ?? {}, batchSize: this.outbox.batchSize, deployVersion: options?.deployVersion })
    this.operations = operations.operations
    this.db = createHeraSqlClient({
      orgId: identity.orgId,
      storage: this.ctx.storage,
      enqueueOutbox: (event) => enqueueOutboxRecord({ storage: this.ctx.storage, orgId: this.key, now: this.now,
        getActiveRequestId: () => this.activeRequestId, event }),
      stageState: this.stateOutbox.stage, enqueueOperation: operations.enqueue, onAfterOutboxCommit: syncAlarmSlot, storageInit: this.storageInit, isPurged: this.purger.isPurged, meter,
    }) as HeraKeyedSqlClient<Key>
    const jobs = createJobScheduler({ ...dueWork, registry: statics.jobs ?? {}, ensureStorage: this.storageInit.ensure,
      syncAlarmSlot, backoffMs: this.alarmErrorBackoffMs })
    this.jobs = jobs.scheduler
    this.runDueWork = (atMs) => Effect.andThen(jobs.runDueJobs(atMs), operations.runDue(atMs))
    // A wake re-arms a platform alarm lost after its rows were written.
    void this.ctx.blockConcurrencyWhile(this.alarmRunner.rearmOnWake)
    guardDurableObjectEntries(this)
  }

  /** True while `purgeStorage()` is running (reset if `beforePurge()` fails). */
  protected isPurging(): boolean { return this.purger.isPurging() }

  /** True once `purgeStorage()` passed `beforePurge`: `this.db` then refuses every statement. */
  protected isPurged(): boolean { return this.purger.isPurged() }

  /** Whether storage is initialised; false until the first write, and again after `deleteAll()`. */
  isInitialized(): boolean { return this.storageInit.isInitialized() }

  getAppliedMigrations(): ReadonlyArray<HeraAppliedMigration> { return this.isInitialized() ? readAppliedMigrations(this.ctx.storage.sql) : [] }

  getPendingOutboxRecords(): ReadonlyArray<HeraOutboxRecord<Key>> {
    return this.isInitialized() ? (readPendingOutboxRecords(this.ctx.storage.sql) as Array<HeraOutboxRecord<Key>>) : []
  }

  /** The newest undelivered state of each `(channel, key)`, oldest version first; RPC-callable. */
  getPendingStateOutboxRecords(): ReadonlyArray<HeraStateOutboxRecord> { return this.stateOutbox.pending() }

  getNextOutboxRetryAt(): number | null {
    return this.isInitialized() ? readNextOutboxRetryAt(this.ctx.storage.sql, this.outbox.ordering) : null
  }

  /** Records moved aside after `outboxMaxAttempts` failed attempts; RPC-callable. */
  getDeadLetteredOutboxRecords(): ReadonlyArray<HeraOutboxDeadLetter<Key>> {
    return this.isInitialized() ? (readDeadLetteredOutboxRecords(this.ctx.storage.sql) as Array<HeraOutboxDeadLetter<Key>>) : []
  }

  /** Moves dead letters (the named ids, or all) back into the outbox, due now; answers the count. */
  replayDeadLetteredOutbox(ids?: ReadonlyArray<string>): number {
    if (!this.isInitialized()) return 0
    const count = replayDeadLetteredOutboxRecords(this.ctx.storage, ids, this.now()).length
    if (count > 0) this.alarmRunner.sync()
    return count
  }

  getDomainAlarmAt(): number | null { return this.isInitialized() ? readDomainAlarmAt(this.ctx.storage.sql) : null }

  getNextCompositeAlarmAt(): number | null {
    return this.isInitialized() ? computeCompositeAlarmAt(this.ctx.storage.sql, this.outbox.ordering) : null
  }

  scheduleDomainAlarm(atMs: number): SyncEffect<void, HeraSqlError> {
    return scheduleDomainAlarmEffect(this.alarmRunner.slot, atMs, this.storageInit.ensure)
  }

  cancelDomainAlarm(): SyncEffect<void, HeraSqlError> {
    return cancelDomainAlarmEffect(this.alarmRunner.slot, this.storageInit.isInitialized)
  }

  protected deliverOutboxBatch(records: ReadonlyArray<HeraOutboxRecord<Key>>): HeraOutboxSinkResult {
    const context = { env: this.env, orgId: this.key, logger: this.logger }
    return deliverToDefaultQueueSink(this.customOutboxSink, records, context)
  }

  /** Sends due states; a receiver fences on `version`, since one may arrive twice. */
  protected deliverStateOutboxBatch(records: ReadonlyArray<HeraStateOutboxRecord>): HeraStateOutboxSinkResult {
    return this.stateOutbox.deliver(records)
  }

  protected onDomainAlarm(_nowMs: number): Effect.Effect<number | void, unknown, never> | Promise<number | void> | number | void {
    return undefined
  }

  /** The isolate's `HeraTelemetry`: alarm passes and `runDoor` doors then export as invocations. Default: none. */
  protected telemetry(): HeraTelemetry | undefined { return undefined }

  private doorHook(): HeraTelemetryHook | undefined {
    const telemetry = this.telemetry()
    return telemetry === undefined ? undefined : { telemetry, waitUntil: (p) => this.ctx.waitUntil(p) }
  }

  /** Runs a plain-stub door as an invocation of `telemetry()` (`door.ts`): pass the method's trailing args. `storage` says what it does to storage (`door-storage.ts`). */
  protected runDoor<A, U = never>(name: string, callArgs: ReadonlyArray<unknown>, body: (within: HeraDoorWithin) => Promise<A>, storage?: HeraDoorStorage<U | Promise<U>>): Promise<A | U> {
    return runDoor(this.doorHook(), name, callArgs, this.doorStorage.body(storage, body))
  }

  /** {@link runDoor} for a synchronous body. */
  protected runDoorSync<A, U = never>(name: string, callArgs: ReadonlyArray<unknown>, body: (within: HeraDoorWithin) => A, storage?: HeraDoorStorage<U>): A | U {
    return runDoorSync(this.doorHook(), name, callArgs, this.doorStorage.bodySync(storage, body))
  }

  /** Runs one alarm pass; `TenantDurableObject` provides its tenant context here. */
  protected runAlarmProgram(program: Effect.Effect<void, never, never>): Promise<void> {
    // hera-allow: raw-effect-run
    return Effect.runPromise(program)
  }

  drainOutbox(nowMs: number = this.now()): Effect.Effect<HeraOutboxDrainResult, never, never> {
    if (!this.isInitialized()) return Effect.succeed({ drained: 0, failed: 0, remaining: 0, nextRetryAt: null })
    return drainOutboxBatchEffect({
      storage: this.ctx.storage, nowMs, now: this.now, settings: this.outbox,
      logger: this.logger, logFields: this.logFields, isInitialized: this.storageInit.isInitialized,
      deliverBatch: (batch) => this.deliverOutboxBatch(batch as ReadonlyArray<HeraOutboxRecord<Key>>),
    })
  }

  drainStateOutbox(nowMs: number = this.now()): Effect.Effect<HeraOutboxDrainResult, never, never> { return this.stateOutbox.drain(nowMs) }

  /** The alarm owner; override to hand it to, say, a Lifecycle host job. Resolved once, lazily. */
  protected createAlarmDriver(): AlarmDriver { return new StorageAlarmDriver(this.ctx.storage) }

  /** Runs or joins the composite pass; one still running after `alarmHandoffMs` goes to a later wake. */
  override alarm(): Promise<void> { return this.alarmRunner.alarm() }

  /**
   * The pass `alarm()` runs, arming nothing; answers the next wake or `null` (`answerCompositePass`)
   * for a host job's `{ rescheduleAt }`. Protected: over RPC, an answer nobody arms strands work.
   */
  protected runCompositePass(): Promise<number | null> { return this.alarmRunner.compositePass() }

  /** Runs before `purgeStorage()` deletes anything; a failure stops the purge with the data intact. */
  protected beforePurge(): BeforePurgeResult { return undefined }

  /** Runs once the storage is gone, before the reset; `this.db` refuses. A failure is logged, and it has 10 s (`purge.ts`). */
  protected afterPurge(): BeforePurgeResult { return undefined }

  /** Empties this object once per instance: alarm, `beforePurge`, `deleteAll`, `afterPurge`, then a deferred reset (`purge.ts`). */
  purgeStorage(): Promise<void> { return this.purger.purge() }

  private async runAlarmPass(nowMs: number, arm: ArmNext): Promise<void> {
    const program = runCompositeAlarmEffect({
      storage: this.ctx.storage, arm, nowMs, now: this.now, alarmErrorBackoffMs: this.alarmErrorBackoffMs,
      logger: this.logger, logFields: this.logFields, service: this.service,
      drainOutbox: (atMs) => this.drainOutbox(atMs),
      drainStateOutbox: (atMs) => this.drainStateOutbox(atMs),
      onDomainAlarm: (atMs) => this.onDomainAlarm(atMs),
      scheduleDomainAlarm: (atMs) => this.scheduleDomainAlarm(atMs),
      runDueWork: this.runDueWork,
      isInitialized: this.storageInit.isInitialized,
      ordering: this.outbox.ordering,
    })
    const { service, logger } = this
    const waitUntil = (p: Promise<unknown>) => this.ctx.waitUntil(p)
    const run = (p: Effect.Effect<void, never, never>) => this.runAlarmProgram(p)
    await this.inAlarmPass.during(() => runAlarmInvocation({ telemetry: this.telemetry(), waitUntil, service, logger, program, run }))
  }
}
