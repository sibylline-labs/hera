import { HeraConfig } from "./core/config/index.js";
import { decision } from "./core/decision/index.js";
import { fn } from "./core/fn/index.js";
import { HeraSchema } from "./core/schema/index.js";
import {
  KeyedDurableObject,
  SyncTx,
  TenantDurableObject,
  getTenantRunStub,
  getTenantStub,
  orgDoName,
  orgRunDoName,
  parseOrgDoName,
  parseOrgRunDoName,
  withJurisdiction,
} from "./server/durable-object/index.js";
import {
  authedRoute,
  bffPassthrough,
  defineEntrypoint,
  prefixRouter,
  publicRoute,
  router,
  tenantRoute,
} from "./server/routes/index.js";
import { defineEventConsumer, defineEventProducer, queueConsumer, queueProducer, queueSend } from "./server/queue/index.js";
import { httpRpcClient, httpRpcMethod, rpcClient, rpcMethod } from "./server/rpc/index.js";
import { createWorker, verifiedOrg } from "./server/service/index.js";
import { entry, worker } from "./server/worker/index.js";

export * from "./core/index.js";
export * from "./server/index.js";
// `/core` and `/server` both export this name; the root carries the server's, with every member.
export { HeraRateLimit } from "./server/rate-limit/index.js";

/**
 * Primary runtime namespace for `@sibylline-labs/hera` (Core + Server plane).
 * Local CLI runtime helpers live exclusively under `@sibylline-labs/hera/cli`.
 */
export const Hera = {
  fn,
  decode: HeraSchema.decode,
  secret: HeraConfig.secret,
  hexKey: HeraConfig.hexKey,
  keyring: HeraConfig.keyring,
  decision,
  publicRoute,
  authedRoute,
  tenantRoute,
  router,
  prefixRouter,
  bffPassthrough,
  rpcMethod,
  rpcClient,
  httpRpcMethod,
  httpRpcClient,
  queueConsumer,
  queueProducer,
  queueSend,
  defineEventProducer,
  defineEventConsumer,
  defineEntrypoint,
  worker,
  entry,
  createWorker,
  verifiedOrg,
  TenantDurableObject,
  KeyedDurableObject,
  getTenantStub,
  orgDoName,
  parseOrgDoName,
  getTenantRunStub,
  orgRunDoName,
  parseOrgRunDoName,
  withJurisdiction,
  SyncTx,
} as const;
