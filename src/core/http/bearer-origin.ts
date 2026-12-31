import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

/** Why `bearerOrigin` refused: no URL, a scheme other than `http:` / `https:`, or `http:` off loopback. */
export const HeraBearerOriginRefusalSchema = Schema.Literals(["unparseable", "protocol", "host"])

export type HeraBearerOriginRefusal = typeof HeraBearerOriginRefusalSchema.Type

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * May a bearer token be sent to `input`? `https:` anywhere; `http:` only when the WHATWG
 * `URL.hostname` is `localhost`, `127.0.0.1` or `[::1]`. Send the request to the returned `URL`,
 * which is what was checked, and refuse redirects: the check says nothing about the next hop.
 */
export function bearerOrigin(input: string | URL): Result.Result<URL, HeraBearerOriginRefusal> {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return Result.fail("unparseable")
  }
  if (url.protocol === "https:") return Result.succeed(url)
  if (url.protocol !== "http:") return Result.fail("protocol")
  return LOOPBACK_HOSTNAMES.has(url.hostname) ? Result.succeed(url) : Result.fail("host")
}
