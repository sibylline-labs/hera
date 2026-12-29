import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { HeraHttp, HeraHttpError, HeraObjectStore } from "../../../src/index.js"

interface Env {
  readonly API_BEARER: string
}

const UpstreamReply = Schema.Struct({
  ok: Schema.Literal(true),
  source: Schema.String,
})

// Exercises HeraHttp redirect refusal ("refuse" and "error") and HeraObjectStore.credentialsFromApiToken
// inside real Cloudflare workerd so native fetch option validation and 3xx handling run end to end.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const params = new URL(request.url).searchParams
    const op = params.get("op") ?? "http"
    const bearer = Redacted.make(env.API_BEARER)

    if (op === "credentials") {
      const result = await Effect.runPromise(
        Effect.result(
          HeraObjectStore.credentialsFromApiToken({
            apiToken: bearer,
            apiBase: "https://api.example.test/client/v4",
          })
        )
      )
      if (result._tag === "Failure") {
        return Response.json({
          ok: false,
          code: result.failure.code,
          fields: result.failure.fields ?? null,
        })
      }
      return Response.json({
        ok: true,
        accessKeyId: Redacted.value(result.success.accessKeyId),
      })
    }

    if (op === "upgrade-probe") {
      const target = params.get("target") ?? "http://127.0.0.1:1/ws"
      let upgradedSocket: WebSocket | null = null
      const trackingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await globalThis.fetch(input, init)
        upgradedSocket = res.webSocket ?? null
        return res
      }) as typeof globalThis.fetch
      const result = await Effect.runPromise(
        Effect.result(
          HeraHttp.get(target, {
            fetch: trackingFetch,
            timeoutMs: 2_000,
            redirect: "manual",
            headers: {
              authorization: Redacted.make(`Bearer ${env.API_BEARER}`),
              upgrade: "websocket",
            },
          })
        )
      )
      const wsReadyState = (upgradedSocket as WebSocket | null)?.readyState ?? null
      if (result._tag === "Failure") {
        const err = result.failure
        if (HeraHttpError.is(err)) {
          return Response.json({
            ok: false,
            reason: err.reason,
            slug: err.slug,
            status: err.status ?? null,
            body: err.body ?? null,
            wsReadyState,
          })
        }
        return Response.json({ ok: false, reason: "RateLimited", status: err.status, wsReadyState })
      }
      return Response.json({ ok: true, status: result.success.status, wsReadyState })
    }

    if (op === "manual-void") {
      const targetPath = params.get("path") ?? "/ok"
      const kind = params.get("kind") ?? "request"
      const allow = params.get("allow") === "1"
      const url = `https://api.example.test${targetPath}`
      const authHeaders = { authorization: Redacted.make(`Bearer ${env.API_BEARER}`) }
      const eff: Effect.Effect<
        { readonly status: number; readonly headers: Headers; readonly byteLength: number },
        HeraHttpError | { readonly _tag: "RateLimitedError"; readonly status: number }
      > =
        kind === "delete"
          ? HeraHttp.delete(url, {
              redirect: "manual",
              ...(allow ? { allowRedirect: true } : {}),
              headers: authHeaders,
            })
          : kind === "bytes"
            ? HeraHttp.requestBytes({
                url,
                method: "POST",
                body: new Uint8Array([1, 2]),
                redirect: "manual",
                ...(allow ? { allowRedirect: true } : {}),
                headers: authHeaders,
              })
            : HeraHttp.request({
                url,
                method: "PUT",
                redirect: "manual",
                ...(allow ? { allowRedirect: true } : {}),
                headers: authHeaders,
              })
      const result = await Effect.runPromise(Effect.result(eff))
      if (result._tag === "Failure") {
        const err = result.failure
        if (HeraHttpError.is(err)) {
          return Response.json({
            ok: false,
            reason: err.reason,
            slug: err.slug,
            status: err.status ?? null,
            message: err.message,
            hasBody: err.body !== undefined,
          })
        }
        return Response.json({ ok: false, reason: "RateLimited", status: err.status })
      }
      const location = result.success.headers.get("location")
      return Response.json({
        ok: true,
        status: result.success.status,
        byteLength: result.success.byteLength,
        hasLocation: location !== null,
      })
    }

    const mode = (params.get("mode") ?? "refuse") as "refuse" | "error" | "manual"
    const targetPath = params.get("path") ?? "/ok"
    const result = await Effect.runPromise(
      Effect.result(
        HeraHttp.get(`https://api.example.test${targetPath}`, {
          redirect: mode,
          schema: UpstreamReply,
          headers: { authorization: Redacted.make(`Bearer ${env.API_BEARER}`) },
        })
      )
    )
    if (result._tag === "Failure") {
      const err = result.failure
      if (HeraHttpError.is(err)) {
        return Response.json({
          ok: false,
          reason: err.reason,
          slug: err.slug,
          status: err.status ?? null,
          message: err.message,
          hasBody: err.body !== undefined,
        })
      }
      return Response.json({ ok: false, reason: "RateLimited", status: err.status })
    }
    return Response.json({
      ok: true,
      status: result.success.status,
      data: result.success.data,
    })
  },
} satisfies ExportedHandler<Env>
