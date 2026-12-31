import * as path from "node:path";
import * as vm from "node:vm";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import type { DstReport } from "../src/testing/dst/index";
import type { Spend } from "./fixtures/dst-spend-suite";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("@sibylline-labs/hera/dst", () => {
  // admits: boundary-io: the `exports` entry a deployed page resolves, bundled for a browser and run where `process`, `require` and `crypto` do not exist; a transitive host or private import shows only in the built graph
  it("resolves to a browser bundle with no host or private module that finds and shrinks a failure", () => {
    const target = pkg.exports["./dst"].default;
    expect(Object.keys(pkg.exports).filter((key) => /^\.\/dst/.test(key))).toEqual(["./dst"]);
    const { outputFiles, metafile } = buildSync({
      stdin: {
        contents: `export * from ${JSON.stringify(path.resolve(ROOT, target))}; export { spendSuite } from "./test/fixtures/dst-spend-suite.ts";`,
        resolveDir: ROOT,
      },
      bundle: true,
      minify: true,
      platform: "browser",
      format: "iife",
      globalName: "dst",
      metafile: true,
      write: false,
    });
    expect(Object.keys(metafile.inputs).filter((file) => /^(node|cloudflare|bun):|node_modules|\/private\//.test(file))).toEqual([]);
    const page = vm.createContext({ performance });
    vm.runInContext(outputFiles[0]!.text, page);
    const evaluate = <T>(code: string): T => JSON.parse(vm.runInContext(`JSON.stringify(${code})`, page) as string) as T;
    expect(evaluate<ReadonlyArray<string>>(`["shrinkDstPlan","simulateDst","describeDstFault","defaultDstReproCommand","makeDstRandom","runDst","makeExternalEntityTwin"].filter((name) => typeof dst[name] !== "function")`)).toEqual([]);
    expect(evaluate<DstReport<Spend>>(`dst.runDst(dst.spendSuite(true), { seeds: { start: 1, count: 100 } })`)).toMatchObject({ status: "pass", seedsRun: 100 });
    const failed = evaluate<DstReport<Spend>>(`dst.runDst(dst.spendSuite(false), { seeds: { start: 1, count: 100 } })`);
    expect(failed.status).toBe("fail");
    expect(failed.shrunkCounterexample?.plan.steps.length).toBeGreaterThan(0);
  });
});
