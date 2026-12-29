import { fn } from "../../core/fn/index.js"
import { nonRetryable } from "./errors.js"
import { workflow } from "./workflow.js"

export { type HeraWorkflowFailure, HeraWorkflowStepError } from "./errors.js"
export { isWorkflowEventType, WORKFLOW_EVENT_TYPE_PATTERN, WORKFLOW_MAX_BYTES } from "./limits.js"
export type {
  HeraWorkflowClass,
  HeraWorkflowDecoded,
  HeraWorkflowEvent,
  HeraWorkflowRollback,
  HeraWorkflowSpec,
  HeraWorkflowStep,
  HeraWorkflowStepOptions,
  HeraWorkflowWaitOptions,
} from "./types.js"

/**
 * The workflow plane's namespace (`@sibylline-labs/hera/workflow`). It lives on its own subpath
 * because it imports `cloudflare:workflows`, which a bundle of the root need not know; `Hera.fn` is
 * repeated here so a workflow module needs one import.
 */
export const Hera = { fn, workflow, nonRetryable } as const
