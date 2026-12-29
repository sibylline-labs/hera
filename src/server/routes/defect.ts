import { HeraConfig } from "../../core/config/index.js"
import { HeraError } from "../../core/errors/index.js"
import { HeraSchema } from "../../core/schema/index.js"

/**
 * Extracts only the structural class/tag identifier of a defect, never its `.message`.
 * A defect that throws when it is looked at is an `UnreadableDefect`.
 */
export function extractSafeDefectName(defect: unknown): string {
  try {
    return readDefectName(defect)
  } catch {
    return "UnreadableDefect"
  }
}

function readDefectName(defect: unknown): string {
  if (typeof defect === "object" && defect !== null) {
    const { _tag: tag } = defect as { readonly _tag?: unknown }
    if (typeof tag === "string") {
      return tag
    }
    const ctorName = (
      defect as { readonly constructor?: { readonly name?: unknown } }
    ).constructor?.name
    if (typeof ctorName === "string" && ctorName.length > 0) {
      return ctorName
    }
    return "ObjectDefect"
  }
  if (typeof defect === "string") {
    return "StringDefect"
  }
  return typeof defect
}

/** Whether a boundary can render `err` as itself. Anything else is a defect and answers a closed `503`. */
export function isCataloguedError(err: unknown): boolean {
  try {
    return (
      HeraError.isAny(err) ||
      HeraSchema.isHeraSchemaError(err) ||
      err instanceof HeraConfig.HeraConfigError
    )
  } catch {
    // A value that throws when it is looked at is not one of Hera's errors.
    return false
  }
}
