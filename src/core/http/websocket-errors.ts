import { ErrorSlug } from "../schema/index.js"
import { bearerOrigin } from "./bearer-origin.js"
import { HeraHttpError, type HeraHttpErrorReason } from "./errors.js"

/** A `HeraHttpError` for one way an outbound socket fails; the slug tells them apart. */
export function socketError(
  reason: HeraHttpErrorReason,
  slug: string,
  url: string,
  extra: {
    readonly status?: number
    readonly timeoutMs?: number
    readonly maxBytes?: number
    readonly cause?: unknown
  } = {}
): HeraHttpError {
  return new HeraHttpError({ reason, slug: ErrorSlug.make(slug), url, method: "GET", ...extra })
}

/** `wss:` and `ws:` read as `https:` and `http:`, which is what `fetch` takes. */
function asHttp(input: string | URL): string {
  return String(input).replace(/^ws(s?):/i, "http$1:")
}

/** Origin and path only: userinfo, a query and a fragment can each hold a credential. */
export function safeSocketUrl(input: string | URL): string {
  try {
    const url = new URL(asHttp(input))
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return "(unparseable url)"
  }
}

/** The URL to upgrade, or `undefined` when nothing may be sent to it. */
export function checkedSocketUrl(
  input: string | URL,
  allowUrl: ((url: URL) => boolean) | undefined
): URL | undefined {
  const checked = bearerOrigin(asHttp(input))
  if (checked._tag === "Failure") return undefined
  const url = checked.success
  if (url.username !== "" || url.password !== "") return undefined
  return allowUrl === undefined || allowUrl(new URL(url.href)) ? url : undefined
}
