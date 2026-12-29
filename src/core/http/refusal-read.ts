import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { decodeResult } from "../schema/index.js"
import { readTextBounded } from "./body-reader.js"
import { DEFAULT_MAX_RESPONSE_BYTES } from "./errors.js"
import { parseRetryAfter } from "./retry-after.js"

/** One entry of a refusal's `issues`, as sent: `code` is not checked against Hera's own set. */
export interface HeraRefusalIssue {
  readonly path: ReadonlyArray<PropertyKey>
  readonly code: string
  readonly expected: string
  readonly message?: string | undefined
}

/**
 * What a refusing upstream answered. `detail` and `issues` can hold text the upstream wrote, so
 * they are `Redacted`: neither prints, nor passes as a `publicMessage`, until it is unwrapped.
 */
export interface HeraRefusal {
  readonly ok: false
  /** The response's own status, whatever the body says. */
  readonly status: number
  /**
   * The code as sent, in Hera's catalog or not: narrow it with `isHeraErrorCode` or a registry's
   * `has`. `unexpected_response` when the body names none.
   */
  readonly code: string
  readonly reason?: string | undefined
  readonly requestId?: string | undefined
  readonly retryAfterSeconds?: number | undefined
  /** The problem's `detail`, or the legacy body's `message`. */
  readonly detail?: Redacted.Redacted<string> | undefined
  /** The issues the upstream sent; for a success body that failed `schema`, those of the decode. */
  readonly issues?: Redacted.Redacted<ReadonlyArray<HeraRefusalIssue>> | undefined
}

export type HeraReply<T> = { readonly ok: true; readonly value: T } | HeraRefusal

export interface HeraReadRefusalOptions {
  /** The most bytes read from the body, a positive safe integer. Default 64 KiB. */
  readonly maxBytes?: number | undefined
}

export interface HeraReadReplyOptions<S extends Schema.Top> {
  readonly schema: S
  /** The most bytes read from the body, success or refusal. A positive safe integer. */
  readonly maxBytes: number
}

const UNEXPECTED_RESPONSE = "unexpected_response"

/** What a code, a reason or a request id looks like. Prose, markup and long values are none. */
const IDENTIFIER = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/

const decodeIssue = Schema.decodeUnknownOption(
  Schema.Struct({
    path: Schema.Array(Schema.Union([Schema.String, Schema.Number])),
    code: Schema.String,
    expected: Schema.String,
    message: Schema.optional(Schema.String),
  })
)

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && IDENTIFIER.test(value) ? value : undefined
}

function asText(value: unknown): Redacted.Redacted<string> | undefined {
  return typeof value === "string" && value !== "" ? Redacted.make(value) : undefined
}

function asIssues(value: unknown): HeraRefusal["issues"] {
  if (!Array.isArray(value)) return undefined
  const issues = value.flatMap((entry) => Option.toArray(decodeIssue(entry)))
  return issues.length > 0 ? Redacted.make(issues) : undefined
}

function asSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" || value < 0) return undefined
  const seconds = Math.ceil(value)
  return Number.isSafeInteger(seconds) ? seconds : undefined
}

type Named = Pick<HeraRefusal, "code" | "reason" | "detail" | "issues">

/** The refusal `body` names: `{ error: { code, message } }`, else a top-level `code`. */
function namedBy(body: Readonly<Record<string, unknown>>): Named | undefined {
  const legacy = isRecord(body.error) ? body.error : {}
  const legacyCode = asIdentifier(legacy.code)
  if (legacyCode !== undefined) return { code: legacyCode, detail: asText(legacy.message) }
  const code = asIdentifier(body.code)
  if (code === undefined) return undefined
  return {
    code,
    reason: asIdentifier(body.reason),
    detail: asText(body.detail),
    issues: asIssues(body.issues),
  }
}

type RefusalSource = Pick<Response, "body" | "headers" | "status">

function toRefusal(response: RefusalSource, read: Option.Option<unknown>): HeraRefusal {
  const body = Option.getOrUndefined(read)
  const sent = isRecord(body) ? body : {}
  const { code, reason, detail, issues } = namedBy(sent) ?? { code: UNEXPECTED_RESPONSE }
  const requestId = asIdentifier(sent.request_id) ?? asIdentifier(response.headers.get("x-request-id"))
  const retryAfterSeconds =
    parseRetryAfter(response.headers.get("retry-after")).retryAfterSeconds ?? asSeconds(sent.retry_after)
  return {
    ok: false,
    status: response.status,
    code,
    ...(reason === undefined ? {} : { reason }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    ...(detail === undefined ? {} : { detail }),
    ...(issues === undefined ? {} : { issues }),
  }
}

/** The body as JSON, an empty one as `undefined`; `None` when it is over the cap, not JSON or unreadable. */
async function readJson(response: Pick<Response, "body">, maxBytes: number): Promise<Option.Option<unknown>> {
  try {
    const { text, truncated } = await readTextBounded(response.body, maxBytes)
    if (truncated) return Option.none()
    return Option.some(text === "" ? undefined : JSON.parse(text))
  } catch {
    return Option.none()
  }
}

function assertCap(maxBytes: number, name: string): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`HeraHttp.${name}: maxBytes must be a positive safe integer`)
  }
}

/**
 * Reads a non-2xx response back into its refusal: the problem+json `HeraHttp.toProblemResponse`
 * writes, or the older `{ error: { code, message } }`. The status is the caller's to check.
 *
 * No response rejects the promise. A body that is over `maxBytes`, not JSON, already read, cut off
 * or without a code is `unexpected_response`, with the status and what the headers say. A code is
 * never derived from the status or the other members. The signal given to `fetch` bounds the wait.
 * A `maxBytes` that is not a positive safe integer rejects with a `RangeError`.
 */
export async function readRefusal(
  response: RefusalSource,
  options: HeraReadRefusalOptions = {}
): Promise<HeraRefusal> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  assertCap(maxBytes, "readRefusal")
  return toRefusal(response, await readJson(response, maxBytes))
}

/**
 * Reads a response into its 2xx body, decoded by `schema`, or its refusal as `readRefusal` answers
 * it. An empty 2xx body decodes as `undefined`. A 2xx body that cannot be read, or fails `schema`,
 * is a refusal with that status and `unexpected_response`.
 */
export async function readReply<S extends Schema.Top>(
  response: RefusalSource & Pick<Response, "ok">,
  options: HeraReadReplyOptions<S>
): Promise<HeraReply<S["Type"]>> {
  assertCap(options.maxBytes, "readReply")
  const read = await readJson(response, options.maxBytes)
  if (!response.ok) return toRefusal(response, read)
  const refusal = toRefusal(response, Option.none())
  if (Option.isNone(read)) return refusal
  const decoded = decodeResult(options.schema, read.value)
  if (decoded._tag === "Success") return { ok: true, value: decoded.success }
  const { issues } = decoded.failure
  return issues.length > 0 ? { ...refusal, issues: Redacted.make(issues) } : refusal
}
