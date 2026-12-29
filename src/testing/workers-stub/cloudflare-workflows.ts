/**
 * Stand-in for the workerd-only `cloudflare:workflows` module, for code that imports
 * `@sibylline-labs/hera/workflow` outside workerd. It holds the error class and no engine: run a
 * workflow's steps on Miniflare.
 *
 * Vitest: `resolve.alias: { "cloudflare:workflows": "@sibylline-labs/hera/testing/cloudflare-workflows" }`.
 * Bun: preload `@sibylline-labs/hera/testing/bun-preload`.
 */
export class NonRetryableError extends Error {
  constructor(message: string, name = "NonRetryableError") {
    super(message)
    this.name = name
  }
}
