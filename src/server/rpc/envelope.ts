import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import { HeraConfig } from "../../core/config/index.js"
import { setOwn, UNREADABLE_FIELD } from "../../core/errors/field-rules.js"
import {
  HeraError,
  type HeraErrorStatus,
  type HeraWireErrorCode,
  resolveCatalogPublicMessage,
  sanitizeErrorFields,
} from "../../core/errors/index.js"
import {
  HeraSchema,
  type HeraSchemaIssue,
  type OrgId,
  RequestId,
} from "../../core/schema/index.js"
import { extractSafeDefectName, isCataloguedError } from "../routes/defect.js"
import type { HeraBoundaryDefectLog } from "../routes/types.js"
import { toPlainValue } from "./plain-value.js"
import type { HeraRpcFail, HeraRpcResult } from "./types.js"

export { toPlainValue } from "./plain-value.js"

export function normalizeServiceSlug(service: string | undefined): string {
  if (service === undefined || service.trim().length === 0) {
    return "service"
  }
  const normalized = service
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
  return normalized.length > 0 ? normalized : "service"
}

export function serviceUnavailableCode(
  service: string | undefined
): `${string}_unavailable` {
  return `${normalizeServiceSlug(service)}_unavailable`
}

export function toPlainIssues(
  issues: ReadonlyArray<HeraSchemaIssue> | undefined
): ReadonlyArray<HeraSchemaIssue> | undefined {
  if (issues === undefined || issues.length === 0) {
    return undefined
  }
  return issues.map((issue) => ({
    path: Array.isArray(issue.path) ? [...issue.path] : [],
    message: String(issue.message),
    code: issue.code ?? "invalid_type",
    expected: String(issue.expected ?? ""),
  }))
}

type WireFields = Readonly<Record<string, unknown>>

/**
 * The mask on the plain copy holds for a member that answers differently on this later read. The
 * clone proves the copy can cross.
 */
function crossFields(masked: WireFields): WireFields | undefined {
  return structuredClone(sanitizeErrorFields(toPlainValue(masked) as WireFields))
}

/**
 * An error's `fields` as the wire carries them. The first mask bounds depth and size, so the
 * recursive `toPlainValue` never meets a value that grew after the error was built. When the fields
 * cannot cross as one graph, each member crosses alone and one that cannot is `"[UNREADABLE]"`.
 */
function toWireFields(fields: WireFields | undefined): WireFields | undefined {
  const masked = sanitizeErrorFields(fields)
  if (masked === undefined) {
    return undefined
  }
  try {
    return crossFields(masked)
  } catch {
    const out: Record<string, unknown> = {}
    for (const [name, member] of Object.entries(masked)) {
      try {
        for (const [key, value] of Object.entries(crossFields({ [name]: member }) ?? {})) {
          setOwn(out, key, value)
        }
      } catch {
        setOwn(out, name, UNREADABLE_FIELD)
      }
    }
    return out
  }
}

/** Issues that throw when read are left out, as in the problem+json body. */
function toWireIssues(
  issues: ReadonlyArray<HeraSchemaIssue> | undefined
): ReadonlyArray<HeraSchemaIssue> | undefined {
  try {
    return toPlainIssues(issues)
  } catch {
    return undefined
  }
}

export function toPlainFailPojo(
  err: HeraError,
  fallbackRequestId?: RequestId
): HeraRpcFail {
  const reqId = err.requestId ?? fallbackRequestId
  const { retryAfter } = err
  const plainIssues = toWireIssues(err.issues)
  const plainFields = toWireFields(err.fields)

  return {
    ok: false,
    status: err.httpStatus,
    code: err.code,
    error: err.code,
    message: err.publicMessage,
    ...(reqId !== undefined ? { requestId: String(reqId) } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    ...(plainIssues !== undefined ? { issues: plainIssues } : {}),
    ...(plainFields !== undefined ? { fields: plainFields } : {}),
  }
}

/**
 * Checks whether an unknown value is a `HeraRpcResult` wire envelope.
 * Refuses `Response` instances, whose `ok` and `status` getters are HTTP reply state rather than an RPC envelope.
 */
export function isHeraRpcResult(
  u: unknown
): u is HeraRpcResult<unknown, HeraWireErrorCode, HeraErrorStatus> {
  if (typeof u !== "object" || u === null || u instanceof Response || !("ok" in u)) {
    return false
  }
  const candidate = u as { readonly ok?: unknown; readonly status?: unknown }
  if (candidate.ok === true) {
    return "value" in u
  }
  if (candidate.ok === false) {
    return typeof candidate.status === "number"
  }
  return false
}

export interface RpcDefectLogOptions {
  readonly requestId: RequestId
  readonly resolvedOrgId: OrgId | undefined
  readonly service: string
  readonly spanName: string
}

export function exitToRpcDefectLog(
  exit: Exit.Exit<unknown, unknown>,
  options: RpcDefectLogOptions
): HeraBoundaryDefectLog | undefined {
  if (Exit.isSuccess(exit)) {
    return undefined
  }

  const cause = exit.cause
  const hasDefectOrInterrupt =
    Cause.hasDies(cause) || Cause.hasInterrupts(cause)

  if (!hasDefectOrInterrupt) {
    const failOpt = Cause.findErrorOption(cause)
    if (Option.isSome(failOpt) && isCataloguedError(failOpt.value)) {
      return undefined
    }
  }

  const dieReasons = cause.reasons.filter(Cause.isDieReason)
  const firstDefect =
    dieReasons.length > 0
      ? dieReasons[0]?.defect
      : Option.getOrUndefined(Cause.findErrorOption(cause))

  return {
    level: "error",
    event: "hera.boundary.defect",
    boundary: "rpc",
    service: options.service,
    operation: options.spanName,
    request_id: options.requestId,
    ...(options.resolvedOrgId !== undefined
      ? { org_id: options.resolvedOrgId }
      : {}),
    defect_kind: Cause.hasInterrupts(cause)
      ? "interrupt"
      : Cause.hasDies(cause)
        ? "die"
        : "uncatalogued",
    defect_name: extractSafeDefectName(firstDefect),
  }
}

export function exitToRpcResult<A>(
  exit: Exit.Exit<A, unknown>,
  options: RpcDefectLogOptions & {
    readonly unavailableCode: `${string}_unavailable`
    readonly onDefect?: ((entry: HeraBoundaryDefectLog) => void) | undefined
  }
): HeraRpcResult<A> {
  if (Exit.isSuccess(exit)) {
    return {
      ok: true,
      value: toPlainValue(exit.value) as A,
    }
  }

  const defectLog = exitToRpcDefectLog(exit, options)
  if (defectLog === undefined) {
    const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    if (HeraError.is(err)) {
      return toPlainFailPojo(err, options.requestId)
    }
    if (HeraError.isDefinedError(err)) {
      return toPlainFailPojo(
        err.toHeraError({ requestId: options.requestId }),
        options.requestId
      )
    }
    if (HeraSchema.isHeraSchemaError(err)) {
      return toPlainFailPojo(
        HeraError.fromSchemaError(
          err,
          "Invalid RPC input payload",
          "invalid_rpc_input"
        ),
        options.requestId
      )
    }
    if (err instanceof HeraConfig.HeraConfigError) {
      return toPlainFailPojo(HeraError.fromConfigError(err), options.requestId)
    }
  } else if (options.onDefect !== undefined) {
    try {
      options.onDefect(defectLog)
    } catch {
      // A defect callback must never reject across the RPC boundary.
    }
  }

  return {
    ok: false,
    status: 503,
    code: options.unavailableCode,
    error: options.unavailableCode,
    message: resolveCatalogPublicMessage(options.unavailableCode, 503),
    requestId: String(options.requestId),
  }
}
