import * as Effect from "effect/Effect"
import { HeraWebSocket } from "../../../src/core/http/index.js"

// The Worker is its own upstream, through the `SELF` service binding.
interface Env {
  readonly SELF: { fetch(url: string, init: RequestInit): Promise<Response> }
}

function upstream(): Response {
  const pair = new WebSocketPair()
  const server = pair[1]
  server.accept()
  server.addEventListener("message", (event) => {
    server.send(new TextEncoder().encode(`bytes:${String(event.data)}`))
    server.send(`text:${String(event.data)}`)
    if (event.data === "bye") server.close(1000, "bye")
  })
  return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": "v2" } })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === "/upstream") return upstream()
    if (path === "/refused") return new Response("no", { status: 403 })
    const session = HeraWebSocket.session(
      {
        url: `https://self.test/${path === "/deny" ? "refused" : "upstream"}`,
        protocols: ["v2", "token.abc"],
        acceptProtocols: ["v2"],
        fetch: (url, init) => env.SELF.fetch(url, init) as never,
      },
      (socket) =>
        Effect.gen(function* () {
          const frames: string[] = []
          const read = Effect.map(socket.receive, (frame) => {
            frames.push(typeof frame === "string" ? frame : new TextDecoder().decode(frame))
          })
          yield* socket.send("ping")
          yield* read
          yield* read
          if (path === "/closed") {
            yield* socket.send("bye")
            yield* read
            yield* read
            yield* read
          }
          return { protocol: socket.protocol, frames }
        })
    )
    return Effect.runPromise(
      session.pipe(
        Effect.map((value) => Response.json(value)),
        Effect.catch((error) =>
          Effect.succeed(Response.json({ slug: "slug" in error ? error.slug : "", status: "status" in error ? error.status : undefined }))
        )
      )
    )
  },
}
