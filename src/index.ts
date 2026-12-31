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
} from "./server/durable-object/index.js";
import {
  authedRoute,
  defineEntrypoint,
  prefixRouter,
  publicRoute,
  router,
  tenantRoute,
} from "./server/routes/index.js";
import { defineEventConsumer, defineEventProducer, queueConsumer, queueProducer } from "./server/queue/index.js";
import { httpRpcClient, httpRpcMethod, rpcClient, rpcMethod } from "./server/rpc/index.js";
import { createWorker, verifiedOrg } from "./server/service/index.js";
import { worker } from "./server/worker/index.js";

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
  rpcMethod,
  rpcClient,
  httpRpcMethod,
  httpRpcClient,
  queueConsumer,
  queueProducer,
  defineEventProducer,
  defineEventConsumer,
  defineEntrypoint,
  worker,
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
  SyncTx,
} as const;
