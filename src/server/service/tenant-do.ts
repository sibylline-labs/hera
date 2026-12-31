import * as Effect from "effect/Effect"
import type { OrgId } from "../../core/schema/index.js"
import { getTenantStub } from "../durable-object/naming.js"
import { TenantIdentityError } from "../durable-object/types.js"
import { DurableObjectNotOwnedError, DurableObjectUnavailableError } from "./errors.js"
import type { HeraServiceSpec, HeraTenantDoError } from "./types.js"

/** The one tenant key pattern `getTenantStub` names objects by. */
const ORG_KEY_PATTERN = "org:<ulid>"

function isNamespace(value: unknown): value is DurableObjectNamespace {
  return typeof (value as Partial<DurableObjectNamespace> | null | undefined)?.idFromName === "function"
}

/** `ctx.tenantDo` for one invocation: `org`'s instance of a Durable Object that `service` owns. */
export function tenantDoAccessor(
  service: HeraServiceSpec,
  env: object,
  org: OrgId | null
): (binding: string) => Effect.Effect<DurableObjectStub, HeraTenantDoError> {
  return (binding) =>
    Effect.suspend((): Effect.Effect<DurableObjectStub, HeraTenantDoError> => {
      const at = { service: service.name, binding }
      const owned = service.owns?.durableObjects?.find((candidate) => candidate.binding === binding)
      if (owned === undefined) {
        return Effect.fail(new DurableObjectNotOwnedError({ ...at, reason: "binding_not_owned" }))
      }
      if (org === null) {
        return Effect.fail(new TenantIdentityError({ reason: "tenantDo needs an invocation with a verified org" }))
      }
      if (service.tenant?.keyPattern !== ORG_KEY_PATTERN) {
        return Effect.fail(new DurableObjectNotOwnedError({ ...at, reason: "tenant_not_org_scoped" }))
      }
      const namespace: unknown = Reflect.get(env, binding)
      if (!isNamespace(namespace)) {
        return Effect.fail(new DurableObjectUnavailableError({ ...at, reason: "binding_missing" }))
      }
      return Effect.try({
        try: () =>
          getTenantStub(namespace, org, {
            useOrgPrefix: true,
            env: env as Record<string, unknown>,
            ...(owned.jurisdiction === "global" ? {} : { jurisdiction: owned.jurisdiction }),
          }),
        catch: (cause) =>
          cause instanceof TenantIdentityError
            ? cause
            : new DurableObjectUnavailableError({ ...at, reason: "lookup_failed" }),
      })
    })
}
