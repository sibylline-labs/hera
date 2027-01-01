import type { DoStorage } from "../../storage.js";
import type { DstSuite } from "../../types.js";
import { type HandlerEnv, handleResourceLifecycle, makeMemoryFenceAdapter, type ResourceFenceAdapter } from "./handler.js";
import { checks, settledChecks } from "./invariants.js";
import {
  type ExternalResourceLifecycleMessage,
  type ExternalResourceLifecycleMode,
  RESOURCE_MODE_BUGS,
  type ResourceLifecycleBugs,
} from "./model.js";
import { externalResourceLifecycleWorkload } from "./workload.js";

export interface ExternalResourceLifecycleSuiteOptions {
  readonly mode: ExternalResourceLifecycleMode;
  readonly bugs?: ResourceLifecycleBugs | undefined;
  /** Optional real SQLite fence adapter to verify `HeraResourceFence` directly under the suite. */
  readonly fenceFactory?: ((storage: DoStorage, bugs: ResourceLifecycleBugs) => ResourceFenceAdapter) | undefined;
  readonly storage?: ((node: string) => DoStorage) | undefined;
}

/**
 * A Durable Object provisioning a two-hop external resource (compute without a pre-create tombstone +
 * a grant Durable Object with commutative revocation tombstones) under wire stalls, timeouts, retries,
 * concurrent cancels, and purges.
 */
export function externalResourceLifecycleSuite(
  options: ExternalResourceLifecycleSuiteOptions
): DstSuite<ExternalResourceLifecycleMessage, undefined, string> {
  const env: HandlerEnv = {
    bugs: options.bugs ?? RESOURCE_MODE_BUGS[options.mode],
    fenceFactory: options.fenceFactory ?? makeMemoryFenceAdapter,
  };
  return {
    name: `external-resource-lifecycle/${options.mode}`,
    generate: externalResourceLifecycleWorkload,
    boot: () => undefined,
    storage: options.storage,
    handle: (context, message) => handleResourceLifecycle(context, env, message),
    invariants: checks,
    settled: settledChecks,
    faults: { kinds: ["delay", "reorder", "duplicate", "timeout-after-mutation"] },
  };
}
