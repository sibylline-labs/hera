# Sessionless MCP Server: `HeraMcp.serve`

`@sibylline-labs/hera/mcp` serves an [MCP](https://modelcontextprotocol.io) endpoint from a Worker with no session. `HeraMcp.serve` takes a toolkit and its handlers and returns `(request) => Promise<Response>`. It answers clients of the current protocol (`2026-07-28`) through Effect's request-scoped server, and clients of `2025-03-26`, `2025-06-18` and `2025-11-25` without opening a session, which most clients in use still do.

A tool can read the HTTP request exactly as sent, body bytes included. A signature that covers the request, such as a request signature's, stays checkable.

The subpath imports `effect/ai`, so it is not in the root barrel or `/server`.

## 1. Usage

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Tool, Toolkit } from "effect/ai"
import { HeraMcp } from "@sibylline-labs/hera/mcp"

const Answer = Schema.Record(Schema.String, Schema.Unknown)

const Lookup = Tool.make("price_lookup", {
  description: "Looks up a price",
  parameters: Schema.Struct({ sku: Schema.String }),
  success: Answer,
  failure: HeraMcp.ToolRefusal,
  dependencies: [HeraMcp.Call],
})

const tools = Toolkit.make(Lookup)

const handlers = tools.toLayer({
  price_lookup: ({ sku }) =>
    Effect.gen(function* () {
      const { requestId } = yield* HeraMcp.Call
      return { sku, pence: 142, requestId }
    }),
})

const mcp = HeraMcp.serve({ name: "prices", version: "1.0.0", instructions: "Prices in pence.", tools, handlers })

export default { fetch: (request: Request) => mcp(request) }
```

`mcp(request)` answers on `/mcp` by default (`path`). A Worker that receives the call over a Service Binding passes the `HttpRpcRequest` envelope from [`/rpc`](workers-and-routes.md) instead of a `Request`.

## 2. What it does

| A client sends | The server answers |
|---|---|
| `2026-07-28` headers | Effect's request-scoped server, as sent |
| `initialize` from `2025-03-26`, `2025-06-18` or `2025-11-25` | The client's own version, `tools` capability, `serverInfo`, `instructions`; no `Mcp-Session-Id` |
| `ping` | `{}` |
| a notification (no `id`) | `202` |
| any other message from an older client | The same message restated as a self-contained `2026-07-28` request, `mcp-method` and `mcp-name` set from the body |
| a request with an `origin` header, or not a `POST` | The server's own answer; the translator does not touch it |

Refused with a `400` JSON-RPC error and never thrown on: a body that is not one JSON-RPC message (a batch, junk, empty), JSON nested deeper than 64 levels, and a method that cannot be a header value. A tool name that cannot be a header value is carried Base64-wrapped, as the protocol says, so the server answers "unknown tool" and not a defect.

## 3. The request, the cap and the id

- **`HeraMcp.Call`** is a `Context.Service` holding `{ request, requestId }`. List it in a tool's `dependencies` and `yield* HeraMcp.Call`. `request` is an `HttpRpcRequest`: the URL, the method, every header pair in order, and the body as the `ArrayBuffer` that was sent. A body Hera restates for an older client does not change it.
- **`maxBodyBytes`** (default 1 MiB) caps the body. A declared `content-length` over it, or a stream that passes it, is a `413` `application/problem+json`, and the server never runs.
- **`x-request-id`** is the incoming valid `x-request-id` (or `cf-ray`), else a minted `req_<ULID>`. The tool reads it as `requestId`, and the response carries it.
- **`services`** is the second argument: `mcp(request, Context.make(Env, env))` hands a tool a Worker binding or any other per-request service. Nothing of a request is kept between calls.
- **`onDefect`** is told of an error that is not a `HeraError`, with the request id and without the error text in any log Hera writes. The client gets a `500` problem response.

## 4. A tool that checks a request signature

A signed request (a proof header over the method, URL and body) is only checkable against the bytes the client sent, so the check needs the bytes the client sent. Fail with a `HeraError`, and `HeraMcp.refusal` turns it into the tool's typed failure.

```ts
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Tool, Toolkit } from "effect/ai"
import { HeraError } from "@sibylline-labs/hera/errors"
import { HeraMcp } from "@sibylline-labs/hera/mcp"
import type { HttpRpcRequest } from "@sibylline-labs/hera/rpc"

/** Your signature verifier: it reads the signed headers and the body bytes of the request. */
class Signatures extends Context.Service<
  Signatures,
  { readonly verify: (request: HttpRpcRequest) => Promise<{ readonly holder: string } | null> }
>()("app/Signatures") {}

const Submit = Tool.make("submit_price", {
  description: "Publishes a price. The HTTP request must be signed by the trader.",
  parameters: Schema.Struct({ sku: Schema.String, pence: Schema.Int }),
  success: Schema.Struct({ accepted: Schema.Boolean, holder: Schema.String }),
  failure: HeraMcp.ToolRefusal,
  dependencies: [HeraMcp.Call, Signatures],
})

const tools = Toolkit.make(Submit)

const handlers = tools.toLayer({
  submit_price: () =>
    Effect.gen(function* () {
      const { request } = yield* HeraMcp.Call
      const signatures = yield* Signatures
      const verified = yield* Effect.promise(() => signatures.verify(request))
      if (verified === null) return yield* HeraError.forbidden("The request is not signed by a known holder")
      return { accepted: true, holder: verified.holder }
    }).pipe(Effect.mapError(HeraMcp.refusal({ help: "Sign this HTTP request and send its proof headers." }))),
})

export const mcp = HeraMcp.serve<typeof tools.tools, never, Signatures>({
  name: "prices",
  version: "1.0.0",
  tools,
  handlers,
})

export default {
  fetch: (request: Request) => mcp(request, Context.make(Signatures, { verify: async () => null })),
}
```

The `help` text rides only on a `401` or `403` refusal; any other status carries `code`, `status` and `detail`.

## 5. Testing

Call the returned function with a `Request`; no server starts. For a signature check, hash or verify `request.body` from `HeraMcp.Call`, as `test/mcp-serve.test.ts` does. `test/workerd/mcp-serve.test.ts` runs the same flow on workerd.
