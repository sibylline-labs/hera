/**
 * Checks that `tsconfig.effect.json` answers for every rule the installed `@effect/tsgo` ships:
 *   bun scripts/effect-lint-policy.ts
 *
 * A severity below `warning` does not fail the lint, and a plugin entry under another name checks
 * nothing and exits 0, so both are refused here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const PLUGIN = "@effect/language-service";
const GATING: ReadonlySet<unknown> = new Set(["error", "warning", "off"]);

interface EffectTsconfig {
  readonly compilerOptions?: {
    readonly plugins?: ReadonlyArray<{
      readonly name?: string;
      readonly diagnosticSeverity?: Readonly<Record<string, unknown>>;
    }>;
  };
}

interface RuleCatalog {
  readonly definitions?: {
    readonly effectLanguageServicePluginDiagnosticSeverityDefinition?: {
      readonly properties?: Readonly<Record<string, { readonly description?: string }>>;
    };
  };
}

/** What is wrong with a policy, one line each; empty when it names every shipped rule at a gating severity. */
export function effectPolicyProblems(tsconfig: EffectTsconfig, catalog: RuleCatalog): readonly string[] {
  const configured = tsconfig.compilerOptions?.plugins?.find(({ name }) => name === PLUGIN)?.diagnosticSeverity;
  if (configured === undefined) return [`no plugin named ${PLUGIN} with a diagnosticSeverity map`];
  const shipped = catalog.definitions?.effectLanguageServicePluginDiagnosticSeverityDefinition?.properties ?? {};
  if (Object.keys(shipped).length === 0) return ["the installed schema lists no rules"];

  // Naming a deprecated rule is itself a finding, so the policy must leave it out.
  const deprecated = (rule: string): boolean => shipped[rule]?.description?.startsWith("Deprecated:") === true;
  return [
    ...Object.keys(shipped)
      .filter((rule) => !deprecated(rule) && !Object.hasOwn(configured, rule))
      .map((rule) => `${rule}: shipped but not configured`),
    ...Object.entries(configured).flatMap(([rule, severity]) => [
      ...(Object.hasOwn(shipped, rule) ? [] : [`${rule}: configured but not shipped`]),
      ...(deprecated(rule) ? [`${rule}: deprecated, remove it`] : []),
      ...(GATING.has(severity) ? [] : [`${rule}: "${String(severity)}" is not error, warning or off`]),
    ]),
  ];
}

function main(root: string): number {
  const { config, error } = ts.readConfigFile(join(root, "tsconfig.effect.json"), (path) => readFileSync(path, "utf8"));
  if (error !== undefined) {
    console.error(`effect-lint-policy: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
    return 1;
  }
  const catalog = JSON.parse(readFileSync(join(root, "node_modules/@effect/tsgo/schema.json"), "utf8")) as RuleCatalog;
  const problems = effectPolicyProblems(config as EffectTsconfig, catalog);
  for (const problem of problems) console.error(`effect-lint-policy: ${problem}`);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(join(import.meta.dirname, "..")));
}
