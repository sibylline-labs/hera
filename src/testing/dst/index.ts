import {
  assertDstPassed,
  dstAwait,
  replayDstPlan,
  replayDstPlanAsync,
  runDst,
  runDstAsync,
} from "./run.js";
import { makeMemoryDoStorage, makeSqlDoStorage } from "./storage.js";

export { DstArb, type DstArbitrary, type DstChoose } from "./arbitrary.js";
export { describeDstFault, makeDstPlan } from "./plan.js";
export { DST_MAX_SEED, type DstRandom, makeDstRandom } from "./prng.js";
export * from "./run.js";
export { type DstSeedHost, defaultDstReproCommand, readPinnedDstSeed } from "./seed.js";
export { shrinkDstPlan } from "./shrink.js";
export { simulateDst } from "./simulate.js";
export * from "./storage.js";
export * from "./twins/external-entity.js";
export type { TwinDelay, TwinOptions } from "./twins/shared.js";
export type { TwinDelivery, TwinWebhooks } from "./twins/webhooks.js";
export type * from "./types.js";

/**
 * `@sibylline-labs/hera/dst` (also `@sibylline-labs/hera/testing/dst`) namespace: deterministic simulation testing. It imports nothing from
 * `node:*`, `cloudflare:workers` or effect, so the suite that runs in CI also runs in a browser.
 */
export const HeraDst = {
  run: runDst,
  runAsync: runDstAsync,
  replay: replayDstPlan,
  replayAsync: replayDstPlanAsync,
  assertPassed: assertDstPassed,
  await: dstAwait,
  memoryStorage: makeMemoryDoStorage,
  sqlStorage: makeSqlDoStorage,
} as const;
