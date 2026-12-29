import { TenantDurableObject } from "../../durable-object/tenant-do.js"
import type { HeraTenantDurableObjectOptions } from "../../durable-object/types.js"
import { HeraAgentModelDial, resolveRun, tierRun } from "../models/dial.js"
import { HeraAgentObject } from "./agent-object.js"
import type { HeraAgentBinding, HeraAgentDef } from "./types.js"

/** What `Hera.agent` answers: an agent object with its definition bound, open to `extends`. */
export type HeraAgentClass<Env> = (abstract new (
  ctx: DurableObjectState,
  env: Env,
  overrides?: HeraTenantDurableObjectOptions
) => HeraAgentObject<Env>) &
  Omit<typeof TenantDurableObject, "prototype">

/** Binds one agent definition to a Durable Object class (`HeraAgentObject`) that a Worker extends and exports. */
export function agent<Env = Record<string, unknown>>(def: HeraAgentDef<Env>): HeraAgentClass<Env> {
  const model = resolveRun(tierRun(def.model, def.fallback))
  const makeDial = () =>
    HeraAgentModelDial.make({ name: def.modelVariable ?? HeraAgentModelDial.variableName(def.agent), model: def.model, fallback: def.fallback })
  // Built here when the variable is in use, so a bad name fails when the class is defined.
  let dial = def.variables === undefined && def.modelVariable === undefined ? undefined : makeDial()
  const binding: HeraAgentBinding<Env> = { def, model, dial: () => (dial ??= makeDial()) }

  abstract class BoundHeraAgent extends HeraAgentObject<Env> {
    constructor(ctx: DurableObjectState, env: Env, overrides?: HeraTenantDurableObjectOptions) {
      super(ctx, env, binding, overrides)
    }
  }
  return BoundHeraAgent
}
