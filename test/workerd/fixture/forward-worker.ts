import * as Effect from "effect/Effect"
import { Hera, HeraHttp } from "../../../src/index.js"

// `HeraHttp.forward` behind `Hera.publicRoute`, against a real HTTP upstream the test runs.
interface Env {
  readonly UPSTREAM: string
}

const encoder = new TextEncoder()

/** Reads the first chunk, then answers a stream that starts with `checked|` and it. */
async function reprefixed(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader()
  const first = await reader.read()
  reader.releaseLock()
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  void (async () => {
    const writer = writable.getWriter()
    await writer.write(encoder.encode("checked|"))
    if (first.value !== undefined) await writer.write(first.value)
    writer.releaseLock()
    await body.pipeTo(writable)
  })()
  return readable
}

interface Extra {
  readonly body?: ReadableStream<Uint8Array>
  readonly signal?: AbortSignal
}

const relay = (request: Request, env: Env, extra: Extra = {}) =>
  HeraHttp.forward(request, {
    origin: env.UPSTREAM,
    ...extra,
    setHeaders: { authorization: "Bearer upstream" },
    allowResponseHeaders: ["etag", "set-cookie"],
    forceResponseHeaders: { "cache-control": "no-store" },
  })

const api = (env: Env, ctx: ExecutionContext) => {
  const route = (path: string) =>
    Hera.publicRoute({
      name: "Smoke.forward",
      service: "workerd-forward-smoke",
      method: "GET",
      path,
      handler: ({ request }) => relay(request, env),
    })
  const push = Hera.publicRoute({
    name: "Smoke.push",
    service: "workerd-forward-smoke",
    method: "POST",
    path: "/push",
    handler: ({ request }) =>
      Effect.promise(() => reprefixed(request.body!)).pipe(
        Effect.flatMap((body) => relay(request, env, { body }))
      ),
  })
  // The caller ends a stream whose upstream has gone silent.
  const deadline = Hera.publicRoute({
    name: "Smoke.deadline",
    service: "workerd-forward-smoke",
    method: "GET",
    path: "/sse",
    handler: ({ request }) => relay(request, env, { signal: AbortSignal.timeout(1_000) }),
  })
  // A revoked terminal: the request is held open until the signal aborts, which closes the socket.
  const revoked = Hera.publicRoute({
    name: "Smoke.revoked",
    service: "workerd-forward-smoke",
    method: "GET",
    path: "/ws-revoked",
    handler: ({ request }) => {
      const signal = AbortSignal.timeout(500)
      ctx.waitUntil(new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })))
      return relay(request, env, { signal })
    },
  })
  return Hera.router([route("/ws"), route("/odd"), revoked, route("/gzip"), deadline, push])
}

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => api(env, ctx)(request),
} satisfies ExportedHandler<Env>
