import { refuseOption, wholeNumber } from "../options.js"
import type { HeraAmbientTrust } from "../permit/types.js"
import type { HeraAmbientParamDeclaration, HeraAmbientParamResolved } from "./types.js"

export type ResolvedSpecs = Readonly<Record<string, HeraAmbientParamResolved>>

const PARAM_KEY = /^[a-z][a-z0-9_]{0,63}$/
/** One printable line: a line break would let a description forge another setting's line. */
const DESCRIPTION = /^[^\p{Cc}\p{Zl}\p{Zp}]{1,200}$/u

function percent(option: string, value: number, min: number, max: number): number {
  wholeNumber(option, value, min)
  return value <= max ? value : refuseOption(option, `must be at most ${max}`)
}

/** Checks a declaration and fills in its bounds, keys in code-unit order. */
export function resolveSpecs(declaration: HeraAmbientParamDeclaration): ResolvedSpecs {
  const keys = Object.keys(declaration).sort()
  if (keys.length === 0) refuseOption("params", "must declare at least one setting")
  const entries = keys.map((key): [string, HeraAmbientParamResolved] => {
    const spec = declaration[key]!
    if (!PARAM_KEY.test(key)) refuseOption("params", "a key must be lowercase letters, digits and _")
    if (!DESCRIPTION.test(spec.description)) {
      refuseOption(`params.${key}.description`, "must be one printable line of 1 to 200 characters")
    }
    const max = percent(`params.${key}.max`, spec.max ?? 100, 0, 100)
    const min = percent(`params.${key}.min`, spec.min ?? 0, 0, max)
    return [
      key,
      Object.freeze({
        default: percent(`params.${key}.default`, spec.default, min, max),
        min,
        max,
        untrusted: percent(`params.${key}.untrusted`, spec.untrusted ?? 0, 0, max),
        description: spec.description,
      }),
    ]
  })
  return Object.freeze(Object.fromEntries(entries))
}

/** `value` as a whole number in the setting's bounds, then under its ceiling unless `internal`. Pure. */
export function boundParam(spec: HeraAmbientParamResolved, value: number, trust: HeraAmbientTrust): number {
  const bounded = Math.min(spec.max, Math.max(spec.min, Math.round(value)))
  return trust === "internal" ? bounded : Math.min(bounded, spec.untrusted)
}

export function formatPromptBlock(specs: ResolvedSpecs, values: Readonly<Record<string, number>>): string {
  const lines = Object.entries(specs).map(([key, spec]) => {
    const given = Object.hasOwn(values, key) ? values[key] : undefined
    // Below `min` is legal here: an untrusted ceiling already lowered it.
    const value =
      given !== undefined && Number.isFinite(given) ? Math.min(spec.max, Math.max(0, Math.round(given))) : spec.untrusted
    return `- ${key}: ${value}% (${spec.description})`
  })
  return ["Control settings (0% to 100%):", ...lines].join("\n")
}
