import { tablePrefix } from "../options.js"
import { formatPromptBlock, resolveSpecs } from "./specs.js"
import { inspectParams, type ParamsContext, paramsMigration, readParams, writeParam } from "./store.js"
import type {
  HeraAmbientParamDeclaration,
  HeraAmbientParamsDefinition,
  HeraAmbientParamsOptions,
} from "./types.js"

/**
 * Declares a closed set of control settings over the calling object's SQLite. Throws
 * `HeraAmbientConfigError` on a key, bound or description out of range; does no I/O.
 *
 * Invariants:
 *  - Only a declared key is ever stored, read or formatted, and only as a whole number from 0 to 100:
 *    no caller's text reaches a prompt through a setting.
 *  - A scope reads its override, else the org default, else the declared default, inside `min` and `max`.
 *  - A scope that is not `internal` never reads above the setting's `untrusted` ceiling, whichever
 *    level the value comes from.
 *  - A scope's write changes that scope alone; the org default moves only through the `"org"` target.
 */
export function defineAmbientParams<const D extends HeraAmbientParamDeclaration>(
  declaration: D,
  options: HeraAmbientParamsOptions = {}
): HeraAmbientParamsDefinition<keyof D & string> {
  const table = `${tablePrefix(options.tablePrefix ?? "ambient")}_params`
  const context: ParamsContext = { table, specs: resolveSpecs(declaration) }
  // One cast at the boundary: the store works on checked strings, the caller on the declared keys.
  return Object.freeze({
    specs: context.specs,
    migration: (version) => paramsMigration(table, version),
    getAll: (db, target) => readParams(context, db, target),
    inspect: (db, target) => inspectParams(context, db, target),
    set: (tx, target, change, now) => writeParam(context, tx, target, change, () => change.value, now),
    adjust: (tx, target, change, now) =>
      writeParam(context, tx, target, change, (current) => current + change.delta, now),
    reset: (tx, target, change, now) => writeParam(context, tx, target, change, () => null, now),
    formatPromptBlock: (values) => formatPromptBlock(context.specs, values),
  } satisfies HeraAmbientParamsDefinition<string>) as unknown as HeraAmbientParamsDefinition<keyof D & string>
}
