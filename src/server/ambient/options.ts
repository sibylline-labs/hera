import * as Schema from "effect/Schema"
import { HeraError } from "../../core/errors/index.js"
import { isSqlIdentifier } from "../durable-object/state-machine/sql.js"

/** Refusal of a burst window or permit declaration. Names the option and the rule, never stored data. */
export const HeraAmbientConfigError = HeraError.define("HeraAmbientConfigError", {
  code: "internal_error",
  publicMessage: "Ambient primitive options are invalid",
  fields: { option: Schema.String, reason: Schema.String },
})
export type HeraAmbientConfigError = InstanceType<typeof HeraAmbientConfigError>

/** Throws the refusal of `option`. */
export function refuseOption(option: string, reason: string): never {
  throw new HeraAmbientConfigError({ option, reason })
}

/** `value`, or a refusal when it is not a whole number of at least `min`. */
export function wholeNumber(option: string, value: number, min: number): number {
  return Number.isSafeInteger(value) && value >= min
    ? value
    : refuseOption(option, `must be a whole number of at least ${min}`)
}

/** `value`, or a refusal when it is outside `[min, max]` or not a number. */
export function numberBetween(option: string, value: number, min: number, max: number): number {
  return value >= min && value <= max ? value : refuseOption(option, `must be between ${min} and ${max}`)
}

/** `value`, or a refusal when it cannot start a table name. */
export function tablePrefix(value: string): string {
  return isSqlIdentifier(value) ? value : refuseOption("tablePrefix", "must be a plain SQL identifier")
}
