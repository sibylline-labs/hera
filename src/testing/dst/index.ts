import {
  assertDstPassed,
  dstAwait,
  replayDstPlan,
  replayDstPlanAsync,
  runDst,
  runDstAsync,
} from "./run.js";
import { makeMemoryDoStorage, makeSqlDoStorage } from "./storage.js";

export { makeDstPlan } from "./plan.js";
export { DST_MAX_SEED, type DstRandom, makeDstRandom } from "./prng.js";
export * from "./run.js";
export { type DstSeedHost, readPinnedDstSeed } from "./seed.js";
export * from "./storage.js";
export type * from "./types.js";

/**
 * `@sibylline-labs/hera/testing/dst` namespace: deterministic simulation testing. It imports nothing from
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
