import * as path from "node:path";
import * as vm from "node:vm";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import type { DstAttestationV1 } from "../src/testing/dst/obligations/index";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("DST obligations as a browser bundle", () => {
  // admits: boundary-io: the built bundle, run where `process`, `crypto`, `btoa` and `require` do not exist; a host global shows only when it executes
  it("runs every obligation in its modes on standard globals alone and reaches no node:* module", () => {
    const { outputFiles, metafile } = buildSync({
      stdin: { contents: `export * from "./src/testing/dst/obligations/index.ts";`, resolveDir: ROOT },
      bundle: true,
      minify: true,
      platform: "browser",
      format: "iife",
      globalName: "obligations",
      metafile: true,
      write: false,
    });
    expect(Object.keys(metafile.inputs).filter((file) => /^(node|cloudflare):/.test(file) || file.includes("node_modules"))).toEqual([]);
    const page = vm.createContext({ performance, TextEncoder });
    vm.runInContext(outputFiles[0]!.text, page);
    const attest = (runner: string, mode: string) =>
      JSON.parse(vm.runInContext(`JSON.stringify(obligations.${runner}({ seed: 1, count: 250, mode: "${mode}" }))`, page) as string) as DstAttestationV1;

    expect(attest("runPrivateFieldDst", "caller-projection").results[0]).toMatchObject({ status: "pass", seedsRun: 250 });
    expect(attest("runPrivateFieldDst", "vulnerable-post-filter").results[0]).toMatchObject({ status: "fail", shrunkCounterexample: { invariantViolated: "response-independent-of-private-fields" } });
    expect(attest("runCustodyDst", "contained-pipeline").results[0]).toMatchObject({ status: "pass", seedsRun: 250 });
    expect(attest("runCustodyDst", "vulnerable-pipeline").results[0]).toMatchObject({ status: "fail" });
    expect(attest("runValueConservationDst", "hardened-ledger").results[0]).toMatchObject({ status: "pass", seedsRun: 250 });
    expect(attest("runValueConservationDst", "rounding-bug").results[0]).toMatchObject({ status: "fail", shrunkCounterexample: { invariantViolated: "entries-balance" } });
    expect(attest("runExternalWebhookLifecycleDst", "hardened-lifecycle").results[0]).toMatchObject({ status: "pass", seedsRun: 250 });
    expect(attest("runExternalWebhookLifecycleDst", "dual-clock-watermark").results[0]).toMatchObject({ status: "fail", shrunkCounterexample: { invariantViolated: "watermark-is-external" } });
  }, 60_000);
});
