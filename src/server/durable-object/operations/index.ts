import type { HeraOperationDefinition } from "./types.js"

export {
  type HeraEnqueueOperation,
  HeraOperationConflictError,
  type HeraOperationContext,
  type HeraOperationDefinition,
  type HeraOperationDrainStatus,
  HeraOperationError,
  HeraOperationFatalError,
  type HeraOperationHandle,
  type HeraOperationInput,
  type HeraOperationOptions,
  type HeraOperationRegistry,
  type HeraOperationResult,
  type HeraOperations,
  type HeraOperationSchema,
  type HeraOperationStatus,
} from "./types.js"

/**
 * Durable operations: `static operations = { send: HeraOperation.define({ payload, result, run }) }`.
 * `define` answers its argument; it is there to type `run` from the two schemas.
 */
export const HeraOperation = {
  define: <Payload, Result, Self = any>(
    definition: HeraOperationDefinition<Payload, Result, Self>
  ): HeraOperationDefinition<Payload, Result, Self> => definition,
} as const
