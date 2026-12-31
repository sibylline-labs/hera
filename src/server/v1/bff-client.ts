import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { fn } from "../../core/fn/index.js"
import type { ValidateBoundaryCalls } from "../../core/v1/boundary-types.js"
import type { ClientSpec, OpenReason } from "../../core/v1/descriptors.js"
import { type ResolveWireId, type WireRef, resolveWireSrn } from "../../core/v1/envelope.js"
import { type DoorSrn, type ObjSrn, type SvcSrn, type WireSrn } from "../../core/v1/srn.js"
import { serviceSlugFromSrn } from "../../core/v1/srn-helpers.js"
import type { EnvelopeValue, ViaChannel } from "../../core/v1/types.js"
import { extractSafeDefectName } from "../routes/response.js"
import {
  type BffHttpMethod,
  type BffRequest,
  type BffRequestContext,
  buildBffHeaders,
  normalizeSlug,
  stripQuery,
} from "./bff-headers.js"
import {
  type BffDecoder,
  type BffOutcome,
  type BffResult,
  decodeBffResponse,
} from "./bff-response.js"
import { freezeClientSpec } from "./freeze.js"

/** Minimal Fetcher interface satisfied by Cloudflare `Fetcher` bindings and test mocks. */
export interface BffFetcher {
  fetch(request: Request): Promise<Response>
}

/**
 * The one raw transport call of `bffClient` and `Hera.bffPassthrough`. A request that cannot be
 * built fails as a rejected fetch does. The failure is what was thrown, so read only its name.
 */
export function fetchOverBinding(
  binding: BffFetcher,
  build: () => Request
): Effect.Effect<Response, unknown> {
  return Effect.tryPromise({
    // @pragma-allow boundary-raw-transport: this call is the governed client boundary's transport
    try: () => binding.fetch(build()),
    catch: (cause) => cause,
  })
}

/** Envelope-locked Effect sender used when a `bffClient` binds a wire envelope (`srn:wire:`). */
export interface LockedBffSend<WireId extends WireSrn> {
  <Dec extends Schema.Top>(
    request: BffRequest,
    decode: Dec
  ): Effect.Effect<EnvelopeValue<WireId, BffResult<Dec["Type"]>>, never, never>
  <T>(
    request: BffRequest,
    decode: (body: unknown) => T | null
  ): Effect.Effect<EnvelopeValue<WireId, BffResult<T>>, never, never>
  <T = unknown>(
    request: BffRequest
  ): Effect.Effect<EnvelopeValue<WireId, BffResult<T>>, never, never>
}

/** Open Effect sender used when a `bffClient` omits runtime/phantom envelope; supports per-call `Env`. */
export interface OpenBffSend {
  <Dec extends Schema.Top, Env extends WireRef | undefined = undefined>(
    request: BffRequest,
    decode: Dec
  ): Effect.Effect<BffOutcome<ResolveWireId<Env>, Dec["Type"]>, never, never>
  <T, Env extends WireRef | undefined = undefined>(
    request: BffRequest,
    decode: (body: unknown) => T | null
  ): Effect.Effect<BffOutcome<ResolveWireId<Env>, T>, never, never>
  <T = unknown, Env extends WireRef | undefined = undefined>(
    request: BffRequest
  ): Effect.Effect<BffOutcome<ResolveWireId<Env>, T>, never, never>
}

/** Typed Effect sender passed to `bffClient({ calls: (send) => ... })` and exposed as `.send`. */
export type BffSend<WireId extends WireSrn | undefined = undefined> =
  [WireId] extends [WireSrn] ? LockedBffSend<WireId> : OpenBffSend

/** Reserved member names on a `BffClient` that a method map cannot shadow. */
export type BffReservedMethodName = "client" | "send" | "calls" | "then"

export type BffMethodMap = Readonly<
  Record<string, (...args: ReadonlyArray<any>) => any>
> & {
  readonly [K in BffReservedMethodName]?: never
}

/** Specification for `bffClient`. */
export interface BffClientSpec<
  To extends DoorSrn | SvcSrn = DoorSrn | SvcSrn,
  Env extends WireRef | undefined = undefined,
  In extends ReadonlyArray<ObjSrn> | undefined = undefined,
  Out extends ReadonlyArray<ObjSrn> | undefined = undefined,
  Methods extends BffMethodMap = Record<never, never>,
> {
  readonly from?: DoorSrn | SvcSrn | undefined
  readonly to: To
  readonly via?: ViaChannel | undefined
  readonly envelope?: Env
  readonly guards?: ReadonlyArray<string> | undefined
  readonly open?: OpenReason | undefined
  readonly pin?: string | undefined
  readonly in?: In
  readonly out?: Out
  /** Resolves the Cloudflare Service Binding (`Fetcher`) per request. `undefined` fails closed with 503. */
  readonly getBinding: () => BffFetcher | null | undefined
  /** Synthetic origin prepended to relative paths on the binding request; defaults to `"https://service.internal"`. */
  readonly baseUrl?: string | undefined
  /** Optional service slug used to derive default unbound/unavailable codes (defaults to `"gateway"`). */
  readonly service?: string | undefined
  /** Refusal code when `getBinding()` returns `undefined`/`null`; defaults to `"gateway_unbound"`. */
  readonly unboundCode?: string | undefined
  /** Refusal code when `binding.fetch()` rejects/throws; defaults to `"gateway_unavailable"`. */
  readonly unavailableCode?: string | undefined
  /** Header name used to forward `clientIp`; defaults to `"x-forwarded-for"`. */
  readonly clientIpHeader?: string | undefined
  /** Optional cookie header sanitizer/filter applied before forwarding. */
  readonly transformCookie?: ((cookie: string) => string) | undefined
  /** Optional supplier of ambient incoming request context (cookie, origin, clientIp, trace hop). */
  readonly getContext?: (() => BffRequestContext | undefined) | undefined
  /** Invoked when `binding.fetch()` rejects/throws (carries safe error name only, never raw message). */
  readonly onTransportError?:
    | ((info: {
        readonly path: string
        readonly method: BffHttpMethod
        readonly errorName: string
      }) => void)
    | undefined
  /** Invoked when upstream returns a 5xx response. */
  readonly onUpstreamError?:
    | ((info: {
        readonly path: string
        readonly method: BffHttpMethod
        readonly status: number
      }) => void)
    | undefined
  /** Encapsulated typed method map built over the single fail-closed `send` function. */
  readonly calls?: ((send: BffSend<ResolveWireId<Env>>) => Methods) | undefined
}

/** Returned `bffClient`: carries `.client`, `.send`, `.calls`, and exposes every method directly. */
export type BffClient<
  To extends DoorSrn | SvcSrn,
  WireId extends WireSrn | undefined,
  In extends ReadonlyArray<ObjSrn> | undefined,
  Out extends ReadonlyArray<ObjSrn> | undefined,
  Methods extends BffMethodMap,
  RuntimeWireId extends WireSrn | undefined = WireId,
> = {
  readonly client: ClientSpec<To, RuntimeWireId, In, Out, Methods>
  readonly send: BffSend<WireId>
  readonly calls: Methods
} & Methods

type ValidateBffCalls<
  WireId extends WireSrn | undefined,
  In extends ReadonlyArray<ObjSrn> | undefined,
  Methods extends BffMethodMap,
> = ValidateBoundaryCalls<
  WireId,
  In extends readonly [ObjSrn, ...ReadonlyArray<ObjSrn>] ? In[number] : never,
  Methods
> extends infer Check
  ? unknown extends Check
    ? unknown
    : { readonly calls: Check }
  : unknown

function buildBffClient(spec: BffClientSpec<any, any, any, any, any>): unknown {
  const baseUrl = (spec.baseUrl ?? "https://service.internal").replace(/\/+$/, "")
  const slug = spec.service !== undefined ? normalizeSlug(spec.service) : undefined
  const unboundCode = spec.unboundCode ?? (slug ? `${slug}_unbound` : "gateway_unbound")
  const unavailableCode =
    spec.unavailableCode ?? (slug ? `${slug}_unavailable` : "gateway_unavailable")
  const spanName = `bff.${normalizeSlug(serviceSlugFromSrn(spec.to))}`

  const sendRaw = fn(spanName)(function* (request: BffRequest, decode?: BffDecoder<unknown>) {
    let binding: BffFetcher | null | undefined
    try {
      binding = spec.getBinding()
    } catch (cause) {
      spec.onTransportError?.({
        path: stripQuery(request.path),
        method: request.method,
        errorName: extractSafeDefectName(cause),
      })
      return { ok: false, status: 503, code: unavailableCode } as BffResult<unknown>
    }
    if (binding === undefined || binding === null) {
      return { ok: false, status: 503, code: unboundCode } as BffResult<unknown>
    }

    const headers = buildBffHeaders(spec, request)
    const body =
      request.body === undefined
        ? undefined
        : typeof request.body === "string"
          ? request.body
          : JSON.stringify(request.body)
    const path = request.path.startsWith("/") ? request.path : `/${request.path}`
    const url = `${baseUrl}${path}`

    const failed = (cause: unknown) =>
      Effect.sync(() => {
        spec.onTransportError?.({
          path: stripQuery(path),
          method: request.method,
          errorName: extractSafeDefectName(cause),
        })
        return { ok: false as const }
      })
    const fetched = yield* fetchOverBinding(
      binding,
      () =>
        new Request(url, {
          method: request.method,
          headers,
          ...(body === undefined ? {} : { body }),
        })
    ).pipe(
      Effect.map((response) => ({ ok: true as const, response })),
      Effect.catch(failed),
      Effect.catchDefect(failed)
    )

    if (!fetched.ok) {
      return { ok: false, status: 503, code: unavailableCode } as BffResult<unknown>
    }
    if (fetched.response.status >= 500) {
      spec.onUpstreamError?.({
        path: stripQuery(path),
        method: request.method,
        status: fetched.response.status,
      })
    }
    return yield* Effect.promise(() => decodeBffResponse(fetched.response, decode))
  })

  const send = sendRaw as unknown as BffSend<any>
  const methods = spec.calls !== undefined ? Object.freeze({ ...spec.calls(send) }) : Object.freeze({})
  const runtimeEnvelope = spec.envelope === undefined ? undefined : resolveWireSrn(spec.envelope)

  const descriptor = freezeClientSpec({
    ...(spec.from === undefined ? {} : { from: spec.from }),
    to: spec.to,
    via: spec.via ?? ("binding" as const),
    ...(runtimeEnvelope === undefined ? {} : { envelope: runtimeEnvelope }),
    ...(spec.guards === undefined ? {} : { guards: spec.guards }),
    ...(spec.open === undefined ? {} : { open: spec.open }),
    ...(spec.pin === undefined ? {} : { pin: spec.pin }),
    ...(spec.in === undefined ? {} : { in: spec.in }),
    ...(spec.out === undefined ? {} : { out: spec.out }),
    ...(spec.calls === undefined ? {} : { calls: methods }),
  })

  return Object.freeze({ ...methods, client: descriptor, send, calls: methods })
}

/**
 * Single-entity BFF client combining boundary metadata, Cloudflare Service Binding fetch,
 * header/trace forwarding, fail-closed 503 handling, RFC 7807 response decoding, and cast-free
 * wire-envelope typing:
 *
 *  - Curried phantom envelope (omits runtime `envelope`): `bffClient<typeof MyEnv>()({ ... })`
 *  - Direct without runtime `envelope` (per-call): `bffClient({ calls: (send) => ({ m: () => send<T, typeof MyEnv>(...) }) })`
 *  - Direct with runtime `envelope`: `bffClient({ envelope: MyEnv.id, ... })`
 */
export function bffClient<const Env extends WireRef>(): <
  const To extends DoorSrn | SvcSrn,
  const In extends ReadonlyArray<ObjSrn> | undefined = undefined,
  const Out extends ReadonlyArray<ObjSrn> | undefined = undefined,
  Methods extends BffMethodMap = Record<never, never>,
>(
  spec: Omit<BffClientSpec<To, ResolveWireId<Env>, In, Out, Methods>, "envelope"> &
    ValidateBffCalls<ResolveWireId<Env>, NoInfer<In>, NoInfer<Methods>>
) => BffClient<To, ResolveWireId<Env>, In, Out, Methods, undefined>
export function bffClient<
  const To extends DoorSrn | SvcSrn,
  const Env extends WireRef | undefined = undefined,
  const In extends ReadonlyArray<ObjSrn> | undefined = undefined,
  const Out extends ReadonlyArray<ObjSrn> | undefined = undefined,
  Methods extends BffMethodMap = Record<never, never>,
>(
  spec: BffClientSpec<To, Env, In, Out, Methods> &
    ValidateBffCalls<ResolveWireId<NoInfer<Env>>, NoInfer<In>, NoInfer<Methods>>
): BffClient<To, ResolveWireId<Env>, In, Out, Methods, ResolveWireId<Env>>
export function bffClient(spec?: BffClientSpec<any, any, any, any, any>): unknown {
  if (spec === undefined) {
    return (innerSpec: BffClientSpec<any, any, any, any, any>) => buildBffClient(innerSpec)
  }
  return buildBffClient(spec)
}
