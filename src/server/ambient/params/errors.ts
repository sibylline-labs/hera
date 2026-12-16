import * as Schema from "effect/Schema"
import { HeraError } from "../../../core/errors/index.js"

/** Refusal of a settings write. It never repeats the key or value it refused. */
export const HeraAmbientParamError = HeraError.define("HeraAmbientParamError", {
  code: "invalid_request",
  publicMessage: "Control setting change refused",
  fields: { reason: Schema.Literals(["unknown_key", "not_a_number"]) },
})
export type HeraAmbientParamError = InstanceType<typeof HeraAmbientParamError>
