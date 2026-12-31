// Run by Bun from `http-stream.test.ts`: `HeraHttp.stream` over a real unix socket. argv: the socket path.
import { gzipSync } from "node:zlib"
import * as Effect from "effect/Effect"
import { HeraHttp } from "../../src/core/http/index"

interface BunServer {
  serve(options: { unix: string; fetch: (request: Request) => Response | Promise<Response> }): { stop(force: boolean): void }
}
const bun = (globalThis as unknown as { readonly Bun: BunServer }).Bun
const unix = process.argv[2]!
const zipped = gzipSync("compressed")

let release = (): void => {}
const server = bun.serve({
  unix,
  fetch: async (request) => {
    const path = new URL(request.url).pathname
    if (path === "/zipped") return new Response(zipped, { status: 418, headers: { "content-encoding": "gzip" } })
    if (path === "/echo") return new Response(request.body)
    return new Response(
      new ReadableStream<Uint8Array>({
        async start(out) {
          out.enqueue(new TextEncoder().encode("data: one\n\n"))
          if (path === "/silent") return
          await new Promise<void>((resolve) => (release = resolve))
          out.enqueue(new TextEncoder().encode("data: two\n\n"))
          out.close()
        },
      })
    )
  },
})

const open = (path: string, options: object = {}) =>
  Effect.runPromise(HeraHttp.stream({ url: `http://daemon${path}`, unix, ...options }))
const caps = { maxFrameBytes: 1024, maxBytes: 4096 }

const events: Array<string> = []
for await (const data of HeraHttp.sseRead(await open("/events"), caps)) {
  events.push(data)
  // The second event is sent only once the first has been read.
  release()
}

const reader = (await open("/silent", { idleTimeoutMs: 50 })).body!.getReader()
await reader.read()
const idle = await reader.read().then(
  () => "none",
  (error: { readonly slug?: string }) => error.slug
)

const relayed = await open("/zipped", { relay: true })
const asSent = Buffer.from(await relayed.arrayBuffer()).equals(zipped)
const upload = new Response("streamed up").body!
const echoed = await (await open("/echo", { method: "POST", body: upload })).text()

server.stop(true)
console.log(JSON.stringify({ events, idle, relayed: [relayed.status, asSent], echoed }))
