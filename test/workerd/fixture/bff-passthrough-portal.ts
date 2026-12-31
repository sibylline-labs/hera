import { type BffFetcher, Hera } from "../../../src/index.js"

interface Env {
  readonly ACCOUNTS?: BffFetcher
}

/** `/api/auth/*` forwards the browser's request; every other path is one JSON call. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const accounts = Hera.bffPassthrough({
      service: "acme-portal",
      binding: env.ACCOUNTS,
      origin: "https://acme-accounts",
      code: "accounts_unavailable",
    })
    const { pathname } = new URL(request.url)
    return pathname.startsWith("/api/auth/")
      ? accounts.forward(request, { route: "/api/auth/*" })
      : accounts.send({ method: "POST", path: pathname, incoming: request.headers, body: { from: "portal" } })
  },
}
