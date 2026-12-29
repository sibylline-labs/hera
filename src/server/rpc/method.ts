import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import { beginHooked, exitIsDefect } from "../../core/telemetry/hook.js"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import type {
  HeraCtx,
  HeraCtxShape,
  HeraTenantCtxShape,
} from "../../core/context/index.js"
import {
  type AnyHeraDefinedError,
  HeraError,
} from "../../core/errors/index.js"
import {
  HeraSchema,
  type HeraSchemaError,
  type OrgId,
  type RequestId,
} from "../../core/schema/index.js"
import type { HeraBoundaryDefectLog } from "../routes/types.js"
import {
  bindCallerHints,
  extractTrailingRpcMeta,
  readInboundTrace,
  resolveRpcInvocationContexts,
  type RpcInboundTrace,
} from "./invoke-meta.js"
import { rpcCtxLayer } from "./ctx-layer.js"
import { CurrentRpcBaggage } from "./trace-context.js"
import {
  exitToRpcDefectLog,
  exitToRpcResult,
  normalizeServiceSlug,
  serviceUnavailableCode,
} from "./envelope.js"
import type { HeraRpcFailOf } from "./fail-of.js"
import type {
  HeraRpcHandlerContext,
  HeraRpcInvokeMeta,
  HeraRpcMethod,
  HeraRpcMethodSpec,
  HeraRpcResult,
  RpcInputDecoded,
} from "./types.js"

function buildRpcMethodProgram<
  InputSchema extends Schema.Top | undefined = undefined,
  A = unknown,
  E = HeraError | AnyHeraDefinedError,
  R = HeraCtx,
>(
  spec: HeraRpcMethodSpec<InputSchema, A, E, R>,
  methodName: string,
  spanName: string,
  rawInput: unknown,
  requestId: RequestId,
  resolvedOrgId: OrgId | undefined,
  heraCtx: HeraCtxShape,
  tenantCtx: HeraTenantCtxShape | undefined,
  inbound: RpcInboundTrace,
  onDefect: ((entry: HeraBoundaryDefectLog) => void) | undefined,
  defectState: { defectReported: boolean }
): Effect.Effect<A, unknown, never> {
  const applyCallAmbient = <X, Err, Env>(effect: Effect.Effect<X, Err, Env>) => {
    const withHints =
      tenantCtx === undefined ? bindCallerHints(inbound)(effect) : effect
    return Effect.provide(withHints, rpcCtxLayer(heraCtx, tenantCtx))
  }

  const reportDefectInFiber = (
    exit: Exit.Exit<unknown, unknown>
  ): Effect.Effect<void> =>
    onDefect === undefined || defectState.defectReported
      ? Effect.void
      : Effect.sync(() => {
          if (defectState.defectReported) return
          const defectLog = exitToRpcDefectLog(exit, {
            requestId,
            resolvedOrgId,
            service: heraCtx.service,
            spanName,
          })
          if (defectLog === undefined) return
          defectState.defectReported = true
          try {
            onDefect(defectLog)
          } catch {
            // A defect callback must never replace the trapped RPC failure envelope with a throw.
          }
        })

  const inner = applyCallAmbient(
    Effect.gen(function* () {
      let decodedInput: unknown = rawInput
      if (spec.input !== undefined) {
        const decodeFn = HeraSchema.decodeUnknownEffect(
          spec.input as unknown as Schema.Codec<
            RpcInputDecoded<InputSchema>,
            unknown,
            never,
            never
          >
        )
        decodedInput = yield* Effect.mapError(
          decodeFn(rawInput),
          (schemaErr: HeraSchemaError) =>
            new HeraError({
              code: "invalid_rpc_input",
              httpStatus: 400,
              publicMessage: "Invalid RPC input payload",
              requestId,
              issues: schemaErr.issues,
              cause: schemaErr,
            })
        )
      }

      yield* Effect.annotateCurrentSpan({
        requestId: heraCtx.requestId,
        request_id: heraCtx.requestId,
        service: heraCtx.service,
        rpc_method: methodName,
        ...(Option.isSome(heraCtx.orgId)
          ? { orgId: heraCtx.orgId.value, org_id: heraCtx.orgId.value }
          : {}),
      })

      const handlerCtx: HeraRpcHandlerContext = {
        method: methodName,
        service: heraCtx.service,
        requestId,
        heraCtx,
        ...(tenantCtx !== undefined ? { tenant: tenantCtx } : {}),
        ...(inbound.traceparent !== undefined
          ? { traceparent: inbound.traceparent }
          : {}),
      }

      return yield* spec.handler(
        decodedInput as RpcInputDecoded<InputSchema>,
        handlerCtx
      )
    }).pipe(Effect.onExit(reportDefectInFiber))
  )

  const withUserLayer = (
    spec.layer !== undefined ? Effect.provide(inner, spec.layer) : inner
  ) as Effect.Effect<A, unknown, never>

  return withUserLayer.pipe(
    Effect.onExit((exit) =>
      onDefect === undefined || defectState.defectReported
        ? Effect.void
        : applyCallAmbient(reportDefectInFiber(exit))
    ),
    Effect.withSpan(
      spanName,
      inbound.parent !== undefined ? { parent: inbound.parent } : undefined
    ),
    Effect.provide(Layer.succeed(CurrentRpcBaggage, inbound.baggage))
  )
}

/**
 * Wraps a Cloudflare `WorkerEntrypoint` or `DurableObject` RPC method.
 *
 * - Decodes `input` via `HeraSchema` (returning `{ ok: false, status: 400, code: "invalid_rpc_input", ... }` on mismatch).
 * - Executes the `Effect` handler inside a named tracing span (`rpc.<service>.<method>`).
 * - Marshals `Exit` into a plain Structured-Clone-safe POJO (`{ ok: true, value }` or `{ ok: false, status, code, error, ... }`).
 * - Traps all unexpected defects (`Cause.die`) into a closed `{ ok: false, status: 503, code: "<service>_unavailable" }`
 *   wire POJO without ever reading or echoing `defect.message`.
 */
export function rpcMethod<
  InputSchema extends Schema.Top | undefined = undefined,
  A = unknown,
  E = HeraError | AnyHeraDefinedError,
  R = HeraCtx,
  const Service extends string = string,
>(
  name: string,
  spec: HeraRpcMethodSpec<InputSchema, A, E, R, Service>
): HeraRpcMethod<InputSchema, A, HeraRpcFailOf<E, InputSchema, Service>>
export function rpcMethod<
  InputSchema extends Schema.Top | undefined = undefined,
  A = unknown,
  E = HeraError | AnyHeraDefinedError,
  R = HeraCtx,
  const Service extends string = string,
>(
  spec: HeraRpcMethodSpec<InputSchema, A, E, R, Service> & { readonly name: string }
): HeraRpcMethod<InputSchema, A, HeraRpcFailOf<E, InputSchema, Service>>
export function rpcMethod<
  InputSchema extends Schema.Top | undefined = undefined,
  A = unknown,
  E = HeraError | AnyHeraDefinedError,
  R = HeraCtx,
>(
  nameOrSpec:
    | string
    | (HeraRpcMethodSpec<InputSchema, A, E, R> & { readonly name: string }),
  maybeSpec?: HeraRpcMethodSpec<InputSchema, A, E, R>
): HeraRpcMethod<InputSchema, A> {
  const spec = typeof nameOrSpec === "string" ? maybeSpec! : nameOrSpec
  const methodName =
    typeof nameOrSpec === "string" ? nameOrSpec : nameOrSpec.name
  const serviceSlug = normalizeServiceSlug(spec.service)
  const spanName = `rpc.${serviceSlug}.${methodName}`
  const unavailableCode = serviceUnavailableCode(serviceSlug)

  const invoke = async (
    ...callArgs: ReadonlyArray<unknown>
  ): Promise<HeraRpcResult<A>> => {
    const { args, meta: trailing } = extractTrailingRpcMeta(callArgs)
    const rawInput = args[0]
    const meta =
      typeof args[1] === "object" && args[1] !== null
        ? (args[1] as HeraRpcInvokeMeta)
        : undefined
    const inbound = readInboundTrace(meta, trailing)
    const { requestId, resolvedOrgId, heraCtx, tenantCtx } =
      resolveRpcInvocationContexts(rawInput, meta, serviceSlug, inbound.hints.requestId)

    const onDefect = meta?.onDefect ?? spec.onDefect
    const defectState = { defectReported: false }
    const runnable = buildRpcMethodProgram(
      spec,
      methodName,
      spanName,
      rawInput,
      requestId,
      resolvedOrgId,
      heraCtx,
      tenantCtx,
      inbound,
      onDefect,
      defectState
    )

    const invocation = beginHooked(spec.telemetry, { name: spanName, source: "internal", traceparent: inbound.traceparent })
    // hera-allow: raw-effect-run
    const exit = await Effect.runPromiseExit(invocation.provide(runnable))

    const result = exitToRpcResult(exit, {
      requestId,
      resolvedOrgId,
      service: heraCtx.service,
      spanName,
      unavailableCode,
      onDefect: defectState.defectReported ? undefined : onDefect,
    })
    invocation.end({ status: result.ok ? 200 : result.status, defect: exitIsDefect(exit) })
    return result
  }

  const rpcFn = ((...callArgs: ReadonlyArray<unknown>) =>
    invoke(...callArgs)) as unknown as HeraRpcMethod<InputSchema, A>

  Object.defineProperties(rpcFn, {
    methodName: { value: methodName, enumerable: true },
    service: { value: serviceSlug, enumerable: true },
  })

  return rpcFn
}
