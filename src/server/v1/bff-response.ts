import * as Schema from "effect/Schema"
import { HeraSchema } from "../../core/schema/index.js"
import type { WireSrn } from "../../core/v1/srn.js"
import type { EnvelopeValue } from "../../core/v1/types.js"

/** Code assigned when a response body does not match its status or decoder contract. */
export const UNEXPECTED_RESPONSE = "unexpected_response"

/** Success arm of a BFF result discriminated union. */
export interface BffOk<T> {
  readonly ok: true
  readonly value: T
}

/** Refusal arm of a BFF result (never throws; carries status, code, and optional reason/detail). */
export interface BffRefusal {
  readonly ok: false
  readonly status: number
  readonly code: string
  readonly reason?: string | undefined
  readonly detail?: string | undefined
}

/** Discriminated result produced by `bffClient` for every request. */
export type BffResult<T> = BffOk<T> | BffRefusal

/** Brands `BffResult<T>` with the wire envelope (`srn:wire:`) when declared. */
export type BffOutcome<WireId extends WireSrn | undefined, T> =
  [WireId] extends [WireSrn] ? EnvelopeValue<WireId, BffResult<T>> : BffResult<T>

/** Decoder for a 2xx BFF response body. */
export type BffDecoder<T> = Schema.Top | ((body: unknown) => T | null)

const isRecord = (u: unknown): u is Readonly<Record<string, unknown>> =>
  typeof u === "object" && u !== null

const asText = (u: unknown): string | undefined => (typeof u === "string" ? u : undefined)

/**
 * Extracts a `BffRefusal` from a non-2xx response body: supports RFC 7807 `application/problem+json`
 * (`code`, optional `reason` / `detail`), nested `{ error: { code } }`, and bare `{ code }`.
 */
export function refusalOf(status: number, body: unknown): BffRefusal {
  if (
    isRecord(body) &&
    "error" in body &&
    isRecord(body.error) &&
    typeof body.error.code === "string"
  ) {
    const reason = asText(body.error.reason)
    const detail = asText(body.error.detail) ?? asText(body.error.message)
    return {
      ok: false,
      status,
      code: body.error.code,
      ...(reason === undefined ? {} : { reason }),
      ...(detail === undefined ? {} : { detail }),
    }
  }
  if (isRecord(body) && typeof body.code === "string") {
    const fieldsReason = isRecord(body.fields) ? asText(body.fields.reason) : undefined
    const reason = asText(body.reason) ?? fieldsReason
    const detail = asText(body.detail)
    return {
      ok: false,
      status,
      code: body.code,
      ...(reason === undefined ? {} : { reason }),
      ...(detail === undefined ? {} : { detail }),
    }
  }
  return { ok: false, status, code: UNEXPECTED_RESPONSE }
}

async function readJsonSafely(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/**
 * Single BFF response decoder: converts any `Response` into `BffResult<T>` without ever throwing.
 */
export async function decodeBffResponse<T>(
  response: Response,
  decode?: BffDecoder<T>
): Promise<BffResult<T>> {
  if (!response.ok) {
    const body = await readJsonSafely(response)
    return refusalOf(response.status, body)
  }
  if (response.status === 204 && decode === undefined) {
    return { ok: true, value: undefined as T }
  }
  const body = await readJsonSafely(response)
  if (decode === undefined) {
    return { ok: true, value: body as T }
  }
  if (Schema.isSchema(decode)) {
    const parsed = HeraSchema.decodeResult(decode, body)
    return parsed._tag === "Success"
      ? { ok: true, value: parsed.success as T }
      : { ok: false, status: response.status, code: UNEXPECTED_RESPONSE }
  }
  try {
    const value = decode(body)
    return value === null
      ? { ok: false, status: response.status, code: UNEXPECTED_RESPONSE }
      : { ok: true, value }
  } catch {
    return { ok: false, status: response.status, code: UNEXPECTED_RESPONSE }
  }
}
