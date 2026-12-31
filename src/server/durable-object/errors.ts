import * as Schema from "effect/Schema"
import { HeraError } from "../../core/errors/index.js"

/**
 * Typed fail-closed error thrown when a `TenantDurableObject` is instantiated or accessed
 * without a valid `OrgId` in `this.ctx.id.name`, or when `Hera.getTenantStub` is given
 * an invalid `OrgId`.
 */
export const TenantIdentityError = HeraError.define("TenantIdentityError", {
  code: "invalid_subject",
  publicMessage:
    "Durable Object instance does not have a valid tenant OrgId identity",
  fields: { reason: Schema.String },
  internal: ["reason"],
})
export type TenantIdentityError = InstanceType<typeof TenantIdentityError>

/** Typed error raised when a declarative SQLite migration fails or violates version ordering. */
export const HeraMigrationError = HeraError.define("HeraMigrationError", {
  code: "internal_error",
  publicMessage: "Durable Object SQLite migration failed",
  fields: {
    version: Schema.Number,
    migrationName: Schema.String,
    reason: Schema.String,
  },
  internal: ["reason"],
})
export type HeraMigrationError = InstanceType<typeof HeraMigrationError>

/** Typed error raised when a `SyncTx` SQL query, statement, or row schema decode fails. */
export const HeraSqlError = HeraError.define("HeraSqlError", {
  code: "internal_error",
  publicMessage: "Durable Object SQLite operation failed",
  fields: { operation: Schema.String, reason: Schema.String },
  internal: ["reason"],
})
export type HeraSqlError = InstanceType<typeof HeraSqlError>

/**
 * Typed error raised when an asynchronous Effect (`Effect.promise`, `Effect.sleep`) is forced
 * into `transactSync` or `transactWithOutbox` at runtime.
 */
export const SyncTxAsyncViolationError = HeraError.define(
  "SyncTxAsyncViolationError",
  {
    code: "internal_error",
    publicMessage:
      "Asynchronous Effect execution is forbidden inside a synchronous SQLite transaction",
    fields: { operation: Schema.String, reason: Schema.String },
    internal: ["reason"],
  }
)
export type SyncTxAsyncViolationError = InstanceType<
  typeof SyncTxAsyncViolationError
>
