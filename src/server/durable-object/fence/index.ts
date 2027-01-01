import { closeAllFences, closeFence, fenceDrainStatus, fenceDrainStatusAll } from "./drain.js"
import { abandonFenceAttempt, acquireFence, finishFenceAttempt, isFenceHeld, renewFence } from "./fence.js"

export {
  type HeraFenceAbandonOptions,
  type HeraFenceAcquireOptions,
  type HeraFenceAcquireResult,
  type HeraFenceDrainAllStatus,
  type HeraFenceDrainStatus,
  type HeraFenceRenewOptions,
  type HeraFenceRenewResult,
} from "./types.js"

/**
 * Monotonic in-flight attempt and timeout drain fence (`_hera_resource_fences`,
 * `_hera_resource_fence_attempts`) for Durable Objects calling external resources across open
 * input gates. Separates live attempt tokens from strictly monotonic abandoned-RPC drain windows
 * so later attempts can never clear an earlier timed-out attempt's drain hold.
 */
export const HeraResourceFence = {
  acquire: acquireFence,
  renew: renewFence,
  isHeld: isFenceHeld,
  finish: finishFenceAttempt,
  abandon: abandonFenceAttempt,
  close: closeFence,
  closeAll: closeAllFences,
  drainStatus: fenceDrainStatus,
  drainStatusAll: fenceDrainStatusAll,
} as const
