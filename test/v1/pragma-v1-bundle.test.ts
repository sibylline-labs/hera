import * as path from "node:path"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")

async function bundleEntry(contents: string) {
  const result = await esbuild.build({
    stdin: {
      contents,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    treeShaking: true,
    minify: true,
    format: "esm",
    metafile: true,
    write: false,
    external: ["cloudflare:workers"],
  })
  const output = result.outputFiles[0]?.text ?? ""
  const outMeta = Object.values(result.metafile?.outputs ?? {})[0]
  const outputInputs = Object.keys(outMeta?.inputs ?? {})
  const parsedInputs = Object.keys(result.metafile?.inputs ?? {})
  return { output, outputInputs, parsedInputs, bytes: Buffer.byteLength(output, "utf8") }
}

describe("v1 descriptor zero-overhead bundle weight", () => {
  // admits: boundary-io: invokes real esbuild bundler with treeShaking to prove (d) => d descriptor imports from ./v1 add literally zero bytes over plain object literals
  it("inlines defineDoor, defineClient, and defineTransition from src/server/v1 with zero byte overhead over raw literals", async () => {
    const plain = await bundleEntry(`
      export const door = {
        door: "app",
        accepts: ["srn:obj:acme/session#cookie@1"],
        returns: ["srn:obj:acme/portal-me#received@1"],
        envelope: "srn:wire:acme/portal-result@1",
        impact_floor: "U1",
      };
      export const client = {
        from: "srn:door:acme-dash/app",
        to: "srn:door:acme-gateway/dash-bff",
        in: ["srn:obj:acme/session#cookie@1"],
      };
      export const tx = {
        name: "verify",
        from: ["srn:obj:acme/session#cookie@1"],
        to: "srn:obj:acme/session#ctx@1",
        anchor: "srn:secret:acme/signing-key",
      };
    `)

    const wrapped = await bundleEntry(`
      import { defineDoor, defineClient, defineTransition } from "./src/server/v1/index.ts";
      export const door = defineDoor({
        door: "app",
        accepts: ["srn:obj:acme/session#cookie@1"],
        returns: ["srn:obj:acme/portal-me#received@1"],
        envelope: "srn:wire:acme/portal-result@1",
        impact_floor: "U1",
      });
      export const client = defineClient({
        from: "srn:door:acme-dash/app",
        to: "srn:door:acme-gateway/dash-bff",
        in: ["srn:obj:acme/session#cookie@1"],
      });
      export const tx = defineTransition({
        name: "verify",
        from: ["srn:obj:acme/session#cookie@1"],
        to: "srn:obj:acme/session#ctx@1",
        anchor: "srn:secret:acme/signing-key",
      });
    `)

    expect(wrapped.outputInputs).toEqual(["<stdin>"])
    expect(wrapped.bytes).toBe(plain.bytes)
  })

  // admits: boundary-io: invokes real esbuild bundler on src/core/v1 (./v1/descriptors) to prove browser bundles never parse or emit effect, server, or node modules
  it("bundles @sibylline-labs/hera/v1/descriptors with zero effect, server, or node modules even in the parsed graph", async () => {
    const built = await bundleEntry(`
      import {
        OPAQUE_HTTP_RAW_SRN,
        defineObject,
        defineEnvelope,
        defineDoor,
        defineClient,
        wrapOpaqueHttpRaw,
      } from "./src/core/v1/index.ts";
      export const Session = defineObject({
        id: "srn:obj:acme/session@1",
        states: { cookie: { kind: "entry" }, ctx: { kind: "minted", owner: "acme-auth" } },
      });
      export const Env = defineEnvelope({
        id: "srn:wire:acme/portal-result@1",
        refusals: [{ code: "unauthorized", retryable: false }],
      });
      export const Door = defineDoor({
        door: "ingress",
        accepts: [OPAQUE_HTTP_RAW_SRN],
      });
      export const Client = defineClient({
        to: "srn:door:acme/ingress",
        in: [Session.srn("cookie")],
      });
      export const raw = wrapOpaqueHttpRaw("ok");
    `)

    const forbidden = built.parsedInputs.filter(
      (p) =>
        p.includes("node_modules/effect") ||
        p.startsWith("src/server/") ||
        p.startsWith("src/cli/") ||
        p.startsWith("node:")
    )
    expect(forbidden).toEqual([])
    expect(built.outputInputs.every((p) => p === "<stdin>" || p.startsWith("src/core/v1/"))).toBe(
      true
    )
    expect(built.bytes).toBeLessThan(4_096)
  })
})
