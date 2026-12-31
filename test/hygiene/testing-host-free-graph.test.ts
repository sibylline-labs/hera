import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { type DstReport, runDst } from "../../src/testing/dst/index";
import { type Spend, spendSuite } from "../fixtures/dst-spend-suite";

const SRC = path.resolve(import.meta.dirname, "../../src");
const VALUE_IMPORT = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm;

/** Every specifier a module reaches at run time (type-only imports are erased), following relative ones. */
function reachedSpecifiers(entry: string): Set<string> {
  const seen = new Set<string>();
  const specifiers = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const match of fs.readFileSync(file, "utf8").matchAll(VALUE_IMPORT)) {
      const specifier = match[1] ?? match[2] ?? "";
      specifiers.add(specifier);
      if (specifier.startsWith(".")) visit(path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
    }
  };
  visit(entry);
  return specifiers;
}

describe("testing subpaths that load outside Node", () => {
  // admits: integration: a transitive node:* or cloudflare:workers import breaks workerd fixtures and browser bundles; no type or single-file lint sees it
  it.each(["sql-cost", "dst", "dst/obligations", "dst/twins"])("testing/%s reaches no node:* or cloudflare:* module", (subpath) => {
    const hostBound = [...reachedSpecifiers(path.join(SRC, "testing", subpath, "index.ts"))].filter((s) => /^(node|cloudflare|bun)(:|$)/.test(s));
    expect(hostBound).toEqual([]);
  });

  // admits: boundary-io: the built bundle, run where `process` and `require` do not exist; a host global shows only when it executes
  it("testing/dst runs 500 seeds as a browser bundle, finds the overspend and stays small", () => {
    const { outputFiles } = buildSync({
      stdin: {
        contents: `export { runDst } from "./src/testing/dst/index.ts"; export { spendSuite } from "./test/fixtures/dst-spend-suite.ts";`,
        resolveDir: path.resolve(SRC, ".."),
      },
      bundle: true,
      minify: true,
      platform: "browser",
      format: "iife",
      globalName: "dst",
      write: false,
    });
    const code = outputFiles[0]!.text;
    // Effect Schema alone is about 80 KB: a bundle this small has not pulled it in.
    expect(code.length).toBeLessThan(20_000);
    const page = vm.createContext({ performance });
    vm.runInContext(code, page);
    const run = (held: boolean) =>
      JSON.parse(vm.runInContext(`JSON.stringify(dst.runDst(dst.spendSuite(${held}), { seeds: { start: 1, count: 500 } }))`, page) as string) as DstReport<Spend>;
    expect(run(true)).toMatchObject({ status: "pass", seedsRun: 500 });
    expect(run(false).shrunkCounterexample).toEqual(JSON.parse(JSON.stringify(runDst(spendSuite(false)).shrunkCounterexample)));
  });
});

describe("subpaths a CLI loads at start-up", () => {
  // admits: integration: one transitive import puts effect, or a node:* module, on every shell start of a CLI that loads the entry; no type or single-file lint sees it
  it.each(["cli/pool/index.ts", "core/config/positive-int.ts"])("%s reaches nothing but Hera's own files", (entry) => {
    expect([...reachedSpecifiers(path.join(SRC, entry))].filter((s) => !s.startsWith("."))).toEqual([]);
  });
});
