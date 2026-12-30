import * as Effect from "effect/Effect"
import { Hex } from "effect/encoding"
import * as Redacted from "effect/Redacted"
import { digestSha256Hex, hmacSha256Chain } from "../crypto/hera-crypto.js"
import { encodeRfc3986 } from "./metadata.js"

/** An S3 key pair; neither half leaves `Redacted` except inside `signSigV4`. */
export interface HeraS3Credentials {
  readonly accessKeyId: Redacted.Redacted<string>
  readonly secretAccessKey: Redacted.Redacted<string>
}

export interface SigV4Input {
  readonly method: string
  readonly url: string
  /** Every header the request will send, except `host` (taken from `url`). */
  readonly headers: Readonly<Record<string, string>>
  /** Lowercase hex SHA-256 of the body (of `""` when there is none). */
  readonly payloadSha256: string
  readonly credentials: HeraS3Credentials
  readonly region: string
  readonly service: string
  /** Signing time, epoch ms. */
  readonly nowMs: number
}

const encoder = new TextEncoder()

/** `20130524T000000Z` from epoch ms. */
export function amzDate(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")
}

function canonicalQuery(params: URLSearchParams): string {
  return [...params.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&")
}

/**
 * AWS Signature Version 4 over WebCrypto (runtime-agnostic: bun, node, workerd). Returns the
 * headers to send: the input headers plus `x-amz-date`, `x-amz-content-sha256` and
 * `authorization`. Every returned header except `authorization` is signed, with `host`.
 */
export function signSigV4(input: SigV4Input): Effect.Effect<Record<string, string>> {
  const url = new URL(input.url)
  const date = amzDate(input.nowMs)
  const day = date.slice(0, 8)
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.headers)) {
    headers[name.toLowerCase()] = value.trim().replace(/\s+/g, " ")
  }
  headers["x-amz-date"] = date
  headers["x-amz-content-sha256"] = input.payloadSha256
  const signed: Record<string, string> = { ...headers, host: url.host }
  const names = Object.keys(signed).sort()
  const signedHeaders = names.join(";")
  const canonicalRequest = [
    input.method,
    url.pathname === "" ? "/" : url.pathname,
    canonicalQuery(url.searchParams),
    names.map((n) => `${n}:${signed[n]}\n`).join(""),
    signedHeaders,
    input.payloadSha256,
  ].join("\n")
  const scope = `${day}/${input.region}/${input.service}/aws4_request`
  // The first four parts derive the signing key; the last is what it signs.
  const signature = Effect.flatMap(digestSha256Hex(canonicalRequest), (digest) =>
    hmacSha256Chain(encoder.encode(`AWS4${Redacted.value(input.credentials.secretAccessKey)}`), [
      day,
      input.region,
      input.service,
      "aws4_request",
      ["AWS4-HMAC-SHA256", date, scope, digest].join("\n"),
    ])
  )
  return Effect.map(signature, (tag) => ({
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${Redacted.value(input.credentials.accessKeyId)}/${scope}, SignedHeaders=${signedHeaders}, Signature=${Hex.encode(tag)}`,
  }))
}
