import * as cloudflareWorkers from "./cloudflare-workers.js"
import * as cloudflareWorkflows from "./cloudflare-workflows.js"

/**
 * `bun test` preload that resolves `cloudflare:workers` and `cloudflare:workflows` to the Hera stubs,
 * so a test can import a `TenantDurableObject` subclass or a `Hera.workflow` class. Add it to `bunfig.toml`:
 * `[test] preload = ["@sibylline-labs/hera/testing/bun-preload"]`.
 */
interface BunPluginBuilder {
  module(id: string, load: () => { exports: Record<string, unknown>; loader: "object" }): void
}

const bun = (
  globalThis as {
    readonly Bun?: { plugin(options: { name: string; setup(build: BunPluginBuilder): void }): void }
  }
).Bun

bun?.plugin({
  name: "hera-cloudflare-workers-stub",
  setup(build) {
    build.module("cloudflare:workers", () => ({ exports: { ...cloudflareWorkers }, loader: "object" }))
    build.module("cloudflare:workflows", () => ({ exports: { ...cloudflareWorkflows }, loader: "object" }))
  },
})
