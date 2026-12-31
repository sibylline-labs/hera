import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { assembleV1Graph, parseV1Sources, parseV2Workspace, projectDeclaredServices, verifyV1, verifyV2 } from "@sibylline-labs/pragma"
import { describe, expect, it } from "vitest"

const GUIDE = join(import.meta.dirname, "../docs/guides/v1-boundaries.md")
const ESTATE = join(import.meta.dirname, "fixtures/pragma-estate")

/** The file each guide section's snippet stands in. A snippet that opens with its own path comment names its file itself. */
const SECTION_FILE: Readonly<Record<string, string>> = {
  "2": "apps/acme-accounts/src/session.ts",
  "3": "apps/acme-accounts/src/verify-session.ts",
  "4": "apps/acme-bus/src/doors.ts",
  "5": "apps/acme-dash/src/clients.ts",
  "7": "apps/acme/src/spend-hold.ts",
}

type Repo = Readonly<Record<string, string>>

function guideFiles(markdown: string): Repo {
  const files: Record<string, string> = {}
  for (const section of markdown.split(/^## (?=\d+\. )/m).slice(1)) {
    const number = section.slice(0, section.indexOf("."))
    for (const [, code = ""] of section.matchAll(/^```(?:ts|typescript)[^\n]*\n([\s\S]*?)^```/gm)) {
      const path = /^\/\/ (apps\/\S+\.ts)\n/.exec(code)?.[1] ?? SECTION_FILE[number]
      if (path === undefined || Object.hasOwn(files, path)) throw new Error(`guide section ${number}: give this snippet a file of its own`)
      files[path] = code
    }
  }
  return files
}

function estateFiles(): Repo {
  const paths = readdirSync(ESTATE, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".ts"))
  return Object.fromEntries(paths.map((path) => [path, readFileSync(join(ESTATE, path), "utf8")]))
}

/** The gates `pragma lint` runs on a checkout: the graph gates over source, then the `pragma.ts` gates over that graph. */
function verify(repo: Repo) {
  const declared = parseV2Workspace(repo)
  const serviceOf = (path: string): string => {
    const dir = path.split("/").slice(0, 2).join("/")
    return declared.services.find((service) => service.dir === dir)?.name ?? dir.slice("apps/".length)
  }
  const sources = Object.entries(repo).filter(([path]) => !path.endsWith("pragma.ts"))
  const workspace = projectDeclaredServices(
    parseV1Sources(sources.map(([path, source]) => ({ path, source, lang: "ts" as const, service: serviceOf(path) }))),
    declared.services
  )
  const assembled = assembleV1Graph(workspace)
  const errors = [...verifyV1(workspace, assembled).errors, ...verifyV2(declared, { graph: assembled.graph }).errors]
  return { workspace, errors: errors.map(({ file, slug, message }) => `${file} ${slug}: ${message}`) }
}

describe("the installed pragma", () => {
  const guide = readFileSync(GUIDE, "utf8")
  const estate = estateFiles()

  // admits: integration: Pragma reads Hera's calls as text, so a form it refuses, or skips without a word, type-checks and passes every other gate
  it("reads the guide's snippets and a createWorker estate, and finds no error", () => {
    const { workspace, errors } = verify({ ...estate, ...guideFiles(guide) })
    expect(errors).toEqual([])
    expect(workspace.transitions.map(({ to }) => to)).toEqual(
      expect.arrayContaining(["srn:obj:acme/session#ctx@1", "srn:obj:acme/spend-hold#reserved@1", "srn:obj:acme-orders/caller#verified"])
    )
    expect(workspace.doors.map(({ door }) => door)).toEqual(
      expect.arrayContaining(["srn:door:acme-bus/ingest", "srn:door:acme-hooks/hook", "srn:door:acme-kiosk/search", "srn:door:acme-orders/rpc", "srn:door:acme-proxy/ingress"])
    )
    expect(workspace.clients.map(({ to }) => to)).toEqual(
      expect.arrayContaining(["srn:door:acme-gateway/dash-bff", "srn:res:cloudflare/queue/events", "srn:svc:acme-accounts", "srn:svc:acme-ledger"])
    )
  })

  // admits: integration: the control for the test above: a guide line with an unknown probe or a foreign owner reaches a gate
  it("refuses a probe outside its grammar and a mint by a service that does not own the state", () => {
    const slugs = (from: string, to: string) => {
      expect(guide).toContain(from)
      return verify({ ...estate, ...guideFiles(guide.replaceAll(from, to)) }).errors.join("\n")
    }
    expect(slugs('probe: "deploy:cloudflare/accounts-org"', 'probe: "do:accounts-org:session-row"')).toContain("anchor-probe-invalid")
    expect(slugs('ctx: { kind: "minted", owner: "acme-accounts" }', 'ctx: { kind: "minted", owner: "acme-billing" }')).toContain("mint-owner-violation")
  })

  // admits: integration: Pragma drops a curried client or a descriptor SRN without a finding, so "no errors" alone cannot tell read from skipped
  it("extracts the curried client, its untagged alias types and the descriptor SRNs", () => {
    const { workspace } = verify({ ...estate, ...guideFiles(guide) })
    expect(workspace.transitions).toContainEqual(
      expect.objectContaining({
        file: "apps/acme-accounts/src/rotate-session.ts",
        from: ["srn:obj:acme/session#presented@1"],
        to: "srn:obj:acme/session#ctx@1",
      })
    )
    expect(workspace.clients).toContainEqual(
      expect.objectContaining({
        file: "apps/acme-portal/src/portal.ts",
        to: "srn:door:acme-gateway/dash-bff",
        in: ["srn:obj:acme/session#cookie@1"],
        out: ["srn:obj:acme/portal-me#received@1"],
        envelope: "srn:wire:acme/portal-result@1",
      })
    )
  })

  // admits: integration: the control for the test above, and for `createWorker`: each broken form reaches a gate
  it.each([
    [
      'id: "srn:obj:acme/session@1",\n  states: { presented: { kind: "entry" }, ctx: { kind: "minted", owner: "acme-accounts" } }',
      'id: "srn:obj:acme/renewal@1",\n  states: { presented: { kind: "entry" }, ctx: { kind: "minted", owner: "acme-billing" } }',
      "rotate-session.ts mint-owner-violation",
    ],
    ['type Cookie = StateOf<typeof Session, "cookie", string>', "type Cookie = string", "portal.ts obj-type-unresolvable"],
    ['from: "srn:door:acme-portal/app",\n    to: "srn:door:acme-gateway/dash-bff"', 'from: "srn:door:acme-portal/app",\n    to: "srn:door:acme-gateway/absent"', "portal.ts contract-target-missing"],
    ["yield* ctx.clients.ledger.record(input.id, total);", "", "orders/pragma.ts arch-declaration-stale"],
    ["ctx.clients.ledger.total(id)", "Hera.fn(id)", "kiosk/pragma.ts arch-declaration-stale"],
    ["Hera.rpcClient(this.env.STOCK).count(id)", "Hera.fn(id)", "kiosk/pragma.ts arch-declaration-stale"],
    ["yield* ctx.clients.ledger.record(input.id, total);", "yield* Hera.rpcClient(env.BILLING).record(input.id, total);", "orders/src/index.ts arch-declaration-missing"],
  ])("turns a broken form into a finding: %s -> %s", (from, to, finding) => {
    const repo = { ...estate, ...guideFiles(guide) }
    expect(Object.values(repo).filter((source) => source.includes(from))).toHaveLength(1)
    const broken = Object.fromEntries(Object.entries(repo).map(([path, source]) => [path, source.replace(from, to)]))
    expect(verify(broken).errors).toContainEqual(expect.stringContaining(finding))
  })
})
