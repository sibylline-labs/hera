import * as Schema from "effect/Schema"
import { HeraError } from "../../core/errors/index.js"

/** A handler asked for a Durable Object its service does not own, or owns without an `org:<ulid>` tenant. */
export const DurableObjectNotOwnedError = HeraError.define("DurableObjectNotOwnedError", {
  code: "forbidden",
  publicMessage: "The service does not own this Durable Object",
  fields: {
    service: Schema.String,
    binding: Schema.String,
    reason: Schema.Literals(["binding_not_owned", "tenant_not_org_scoped"]),
  },
})
export type DurableObjectNotOwnedError = InstanceType<typeof DurableObjectNotOwnedError>

/** An owned Durable Object whose binding is missing from `env`, or whose namespace refused the lookup. */
export const DurableObjectUnavailableError = HeraError.define("DurableObjectUnavailableError", {
  code: "durable_object_unavailable",
  publicMessage: "The Durable Object is unavailable",
  fields: {
    service: Schema.String,
    binding: Schema.String,
    reason: Schema.Literals(["binding_missing", "lookup_failed"]),
  },
})
export type DurableObjectUnavailableError = InstanceType<typeof DurableObjectUnavailableError>
