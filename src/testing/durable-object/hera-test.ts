import { HeraTest as HeraTestCore } from "../hera-test.js";
import {
  makeTestTenantDoHarness,
  triggerAlarm,
} from "./do-harness.js";
import { makeTestDurableObjectState } from "./do-state-harness.js";
import { inspectOutbox, inspectStateOutbox } from "./inspect-outbox.js";
import { makeTestSqlCost } from "../sql-cost/index.js";
import { makeTestLayer } from "./test-layer.js";
import { makeTestSocketPair } from "./test-sockets.js";

/**
 * `@sibylline-labs/hera/testing/durable-object` namespace: the `/testing` `HeraTest` plus the
 * in-memory SQLite DO harness, with `layer` backing `HeraTenantCtx.db` by that harness.
 */
export const HeraTest = {
  ...HeraTestCore,
  layer: makeTestLayer,
  makeTestLayer,
  inspectOutbox,
  inspectStateOutbox,
  triggerAlarm,
  tenantDoHarness: makeTestTenantDoHarness,
  makeTestTenantDoHarness,
  makeTestDurableObjectState,
  socketPair: makeTestSocketPair,
  makeTestSocketPair,
  sqlCost: makeTestSqlCost,
  makeTestSqlCost,
} as const;
