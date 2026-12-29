import * as Redacted from "effect/Redacted";
import { NAME_RULES } from "./scrub-names.js";
import { SCRUB_RULES, type ScrubClass, type ScrubRule } from "./scrub-rules.js";
import { tokenPrefixRules } from "./token-prefixes.js";

export { REDACTION_CLASSES, type RedactionClass, type ScrubClass } from "./scrub-rules.js";

export interface ScrubFreeTextResult {
  readonly text: string;
  readonly redactions: ReadonlyArray<ScrubClass>;
}

/** A bound on table passes, so text built to need one pass per layer cannot make a scrub quadratic. */
const MAX_PASSES = 32;

/** Expands `$1`-style references against a replacer's `(full, ...groups, offset, input)` args. */
function expandGroups(template: string, args: ReadonlyArray<string>): string {
  const groups = args.slice(1, -2);
  return template.replace(/\$(\d)/g, (_, n: string) => groups[Number(n) - 1] ?? "");
}

function scrubPass(text: string, rules: ReadonlyArray<ScrubRule>, hitSet: Set<ScrubClass>): string {
  let out = text;
  for (const rule of rules) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    const replace = rule.replace;
    out = out.replace(regex, (...args: string[]) => {
      const full = args[0] ?? "";
      const res =
        typeof replace === "string" ? expandGroups(replace, args) : replace(...args);
      if (res !== full) hitSet.add(rule.cls);
      return res;
    });
  }
  return out;
}

/**
 * Repeats the built-in table to its fixed point: one rule's marker can give another its boundary.
 * `NAME_RULES` run only on a pass the table left unchanged, so they never take text it would redact.
 */
function scrubBuiltIn(text: string, hitSet: Set<ScrubClass>): string {
  let out = text;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let next = scrubPass(out, SCRUB_RULES, hitSet);
    if (next === out) next = scrubPass(out, NAME_RULES, hitSet);
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Scrubs free-text diagnostic strings across the credential classes in `scrub-rules.ts`, the
 * names in `scrub-names.ts` and the prefixes added with `registerTokenPrefixes`.
 * Runs the table to its fixed point, then the registered prefixes over what it left; scrubbing the
 * output again returns it unchanged with no redactions.
 *
 * Also handles `Redacted<T>` values safely without ever unwrapping them.
 */
export function scrubFreeText(input: unknown): ScrubFreeTextResult {
  if (Redacted.isRedacted(input)) {
    return { text: "<redacted>", redactions: ["assignment"] };
  }
  const source = typeof input === "string" ? input : String(input ?? "");
  if (source.length === 0) {
    return { text: "", redactions: [] };
  }

  const hitSet = new Set<ScrubClass>();
  let out = scrubBuiltIn(source, hitSet);
  // A registered token's marker can give a built-in class the boundary it lacked, so the table runs
  // again after each pass that changed the text. Every change swaps plain text for a marker, so it ends.
  for (;;) {
    const next = scrubPass(out, tokenPrefixRules(), hitSet);
    if (next === out) break;
    out = scrubBuiltIn(next, hitSet);
  }

  return { text: out, redactions: Array.from(hitSet) };
}
