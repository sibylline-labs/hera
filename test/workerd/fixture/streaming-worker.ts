import * as Effect from "effect/Effect"
import { defineArchetype, defineDoor, defineService } from "@sibylline-labs/pragma/contracts"
import { createWorker, Hera, HeraError, HeraHttp } from "../../../src/index.js"

interface Env {
  readonly UPSTREAM: Fetcher
}

const service = defineService("acme-live", {
  archetype: defineArchetype("EdgeGateway", { summary: "One public edge." }),
  doors: {
    http: defineDoor({
      door: "srn:door:acme-live/http",
      accepts: ["srn:wire:acme/live-request@1"],
      exposure: "public",
      open: { because: "a public feed" },
    }),
  },
})

const HEADER_TIMEOUT_MS = 200
const IDLE_TIMEOUT_MS = 200

const open = (env: Env, path: string) =>
  HeraHttp.stream({
    url: `http://upstream${path}`,
    fetch: env.UPSTREAM.fetch.bind(env.UPSTREAM) as unknown as typeof fetch,
    headerTimeoutMs: HEADER_TIMEOUT_MS,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
  })

const live = createWorker<Env>()(service, {
  http: ({ env }, path: string) =>
    path === "/live"
      ? // A plain streaming Response the handler builds itself.
        Effect.promise(() => env.UPSTREAM.fetch("http://upstream/gated")).pipe(
          Effect.map((upstream) => new Response(upstream.body, { status: 203, headers: { "content-type": "text/event-stream" } }))
        )
      : open(env, "/gated").pipe(Effect.mapError(() => HeraError.internal())),
})

const routes = (env: Env) =>
  Hera.router(
    (["/live", "/relay"] as const).map((path) =>
      Hera.publicRoute({
        method: "GET",
        service: "acme-live",
        path,
        handler: () => live.dispatch("http", { env, org: null }, path),
      })
    )
  )

/** The slug `HeraHttp.stream` ends with, and how many chunks came first. */
async function outcome(env: Env, path: string): Promise<Response> {
  let chunks = 0
  try {
    const response = await Effect.runPromise(open(env, path))
    const reader = response.body!.getReader()
    while (!(await reader.read()).done) chunks += 1
    return Response.json({ slug: "none", chunks })
  } catch (error) {
    return Response.json({ slug: (error as { readonly slug?: string }).slug ?? String(error), chunks })
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const path = url.searchParams.get("outcome")
    return path === null ? routes(env)(request) : outcome(env, path)
  },
} satisfies ExportedHandler<Env>
