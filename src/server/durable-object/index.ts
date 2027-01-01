export {
  getTenantStub,
  orgDoName,
  parseOrgDoName,
  resolveTenantDoOrgId,
  withJurisdiction,
} from "./naming.js"
export {
  getTenantRunStub,
  isRunKey,
  type OrgRun,
  orgRunDoName,
  parseOrgRunDoName,
} from "./run-naming.js"
import { queueSink } from "./outbox/queue-sink.js"
import { seedSequenceSql } from "./outbox/sequence.js"
import { planQueueSends, QUEUE_LIMITS, utf8Bytes } from "./outbox/send-chunks.js"

export { computeOutboxBackoffMs } from "./outbox/schema.js"
export {
  type HeraOutboxEncodedMessage,
  type HeraOutboxQueueSinkOptions,
  type HeraOutboxRejection,
} from "./outbox/queue-sink.js"
export { type HeraOutboxQueueLimits, type QueueSendPlan } from "./outbox/send-chunks.js"
export type {
  HeraStageState,
  HeraStateOutboxDeliveryReport,
  HeraStateOutboxFailure,
  HeraStateOutboxInput,
  HeraStateOutboxOptions,
  HeraStateOutboxRecord,
  HeraStateOutboxSinkResult,
  StateOutboxDeliverySink,
} from "./outbox/state-types.js"
export { SyncTx } from "./sql/sync-tx.js"
export { hasSqlTable } from "./sql/storage-adapter.js"
export { hasSqlTableTx } from "./sql/table-probe.js"
export {
  HERA_SQL_COST_DEFAULTS,
  HERA_SQL_HOT_QUERY,
  type HeraSqlCostOp,
  type HeraSqlCostOptions,
  type HeraSqlCostSample,
  type HeraSqlCostThresholds,
} from "./sql/sql-cost.js"
export {
  HERA_SQL_COST_VARIABLE,
  HeraSqlCostDial,
  type HeraSqlCostDialOptions,
} from "./sql/sql-cost-dial.js"
export { normalizeSqlShape, SQL_SHAPE_MAX } from "./sql/sql-shape.js"
export { type HeraDoorWithin, runDoor, runDoorSync } from "./door.js"
export { type HeraDoorStorage, type HeraStorageCreationOptions } from "./door-storage.js"
export * from "./operations/index.js"
export * from "./state-machine/index.js"
export * from "./revocation/index.js"
export * from "./fence/index.js"
export * from "./cache/index.js"
export * from "./socket/index.js"
export { HeraDurableObjectBase, type HeraDurableObjectIdentity } from "./base-do.js"
export { type AlarmDriver, StorageAlarmDriver } from "./alarm-driver.js"
export { type BeforePurgeResult } from "./purge.js"
export {
  HeraJobError,
  type HeraJobHandler,
  type HeraJobKeyRow,
  type HeraJobNames,
  type HeraJobRegistry,
  type HeraJobScheduler,
  type HeraJobWhen,
} from "./jobs/types.js"
export { DurableObjectKeyError, type HeraKeyCodec, requireDurableObjectName } from "./key-codec.js"
export { type HeraKeyedDurableObjectOptions, KeyedDurableObject } from "./keyed-do.js"
export { TenantDurableObject } from "./tenant-do.js"
export {
  type HeraAppliedMigration,
  type HeraDoJurisdiction,
  type HeraGetTenantRunStubOptions,
  type HeraGetTenantStubOptions,
  type HeraKeyedSqlClient,
  type HeraKeyedSyncTx,
  type HeraLegacyMigrationLedger,
  type HeraMigration,
  HeraMigrationError,
  type HeraOutboxBackoffOptions,
  type HeraOutboxDeadLetter,
  type HeraOutboxDeliveryReport,
  type HeraOutboxDrainResult,
  type HeraOutboxFailure,
  type HeraOutboxOrdering,
  type HeraEnqueueOutbox,
  type HeraOrderedOutboxEventInput,
  type HeraOrderedOutboxRecord,
  type HeraOutboxEventInput,
  type HeraOutboxRecord,
  type HeraSqlClient,
  HeraSqlError,
  type HeraSqlExecResult,
  type HeraSyncTx,
  type HeraTenantDurableObjectOptions,
  type OrgDurableObjectName,
  type OrgRunDurableObjectName,
  type OutboxDeliveryContext,
  type OutboxDeliverySink,
  type OutboxQueueBinding,
  type OutboxQueueContentType,
  type SyncEffect,
  SyncEffectTypeId,
  SyncTxAsyncViolationError,
  type SyncTxInput,
  type SyncYieldable,
  TenantIdentityError,
} from "./types.js"

/**
 * Outbox delivery helpers: `queueSink` is a `deliverOutboxBatch` that sends to a
 * Cloudflare Queue inside its limits and rejects an oversize record without blocking the rest;
 * `seedSequenceSql` raises the ordered-enqueue sequence to a counter a migration or restore carries over.
 */
export const HeraOutbox = {
  queueSink,
  seedSequenceSql,
  planQueueSends,
  utf8Bytes,
  QUEUE_LIMITS,
} as const
