// Compile-time checks, run by `tsc --noEmit`: no queue consumer, workflow or Durable Object tenant
// boundary provides `HeraAuthedCtx`, so each refuses a handler that requires it.
import * as Effect from "effect/Effect"
import type { TenantDurableObject } from "../src/server/durable-object/index"
import { Hera as WorkflowHera } from "../src/server/workflow/index"
import { Hera, HeraAuthedCtx } from "../src/index"

const needsAuthed = Effect.map(HeraAuthedCtx, () => undefined)

export function assertQueueHandlerEnvGates(): void {
  // @ts-expect-error batch handler
  Hera.queueConsumer({ name: "batch", handler: () => needsAuthed })
  // @ts-expect-error message handler
  Hera.queueConsumer({ name: "message", settle: "message", handler: () => needsAuthed })
  // @ts-expect-error group handler
  Hera.queueConsumer({ name: "group", settle: "group", groupBy: () => "a", handler: () => needsAuthed })
  // @ts-expect-error onInvalid
  Hera.queueConsumer({ name: "invalid", settle: "message", onInvalid: () => needsAuthed, handler: () => Effect.void })
}

export function assertWorkflowEnvGates(): void {
  // @ts-expect-error run
  WorkflowHera.workflow()({ name: "run", run: () => needsAuthed })
  // @ts-expect-error a step body's requirement reaches run
  WorkflowHera.workflow()({ name: "step", run: (_event, step) => step.do("s", () => needsAuthed) })
  WorkflowHera.workflow()({
    name: "rollback",
    // @ts-expect-error so does a step rollback's
    run: (_event, step) => step.do("s", () => Effect.void, { rollback: () => needsAuthed }),
  })
}

export function assertTenantCtxEnvGate(tenantObject: TenantDurableObject): void {
  // @ts-expect-error runWithTenantCtx provides HeraTenantCtx only
  void tenantObject.runWithTenantCtx(needsAuthed)
}
