import * as Effect from "effect/Effect"
import { HeraError } from "../../core/errors/index.js"
import { fn } from "../../core/fn/index.js"
import type { ClientSpec } from "../../core/v1/descriptors.js"
import { type WireRef, resolveWireSrn } from "../../core/v1/envelope.js"
import type { ObjSrn, ResSrn } from "../../core/v1/srn.js"
import { serviceSlugFromSrn } from "../../core/v1/srn-helpers.js"
import type { ObjSrnOf, QueueWireMessage } from "../../core/v1/types.js"
import { normalizeSlug } from "./bff-headers.js"
import { freezeClientSpec } from "./freeze.js"

/** Minimal Cloudflare Queue binding satisfied by `Queue<B>` and test mocks. */
export interface QueueSendBinding<B = unknown> {
  send(body: B, options?: QueueSendOptions): Promise<unknown>
}

/** Specification for `queueClient`: a `defineClient` targeting a queue resource (`via: "queue:push"`). */
export interface QueueClientSpec<
  To extends ResSrn = ResSrn,
  In extends ReadonlyArray<ObjSrn> = ReadonlyArray<ObjSrn>,
  Env extends WireRef | undefined = WireRef | undefined,
> extends ClientSpec<To, Env, In, undefined, undefined> {
  readonly to: To
  readonly via?: "queue:push" | undefined
  readonly in: In
  readonly envelope?: Env
}

/**
 * If `Payload` is a branded `ObjValue`, its state SRN must match `Obj`; plain unbranded payloads
 * pass through freely.
 */
type ValidPayloadForObj<Obj extends ObjSrn, Payload> =
  [ObjSrnOf<Payload>] extends [never]
    ? Payload
    : [ObjSrnOf<Payload>] extends [Obj]
      ? Payload
      : never

/** Typed queue producer carrying its frozen Pragma v1 `QueueClientSpec` on `.client`. */
export interface QueueClient<D extends QueueClientSpec = QueueClientSpec> {
  readonly client: D
  /**
   * Sends `payload` tagged with `objSrn` (and optional `srn:wire:` `envelope`). Undeclared object
   * SRNs fail at compile time AND fail closed at runtime with `400 bad_request` before touching
   * `binding.send`.
   */
  send<Obj extends D["in"][number], Payload>(
    binding: QueueSendBinding<QueueWireMessage<NoInfer<Obj>, NoInfer<Payload>>>,
    objSrn: Obj,
    payload: Payload & ValidPayloadForObj<Obj, Payload>,
    options?: QueueSendOptions
  ): Effect.Effect<void, HeraError>
}

/**
 * Typed Cloudflare Queues producer backed by a Pragma v1 `defineClient` targeting
 * `srn:res:cloudflare/queue/...`.
 */
export function queueClient<const D extends QueueClientSpec>(spec: D): QueueClient<D> {
  if (spec.in.length === 0) {
    throw new TypeError(`queueClient("${spec.to}"): in must declare at least one object SRN`)
  }
  const frozenSpec = freezeClientSpec(spec)
  const wireEnvelope =
    frozenSpec.envelope === undefined ? undefined : resolveWireSrn(frozenSpec.envelope)
  const allowed = new Set<string>(frozenSpec.in)
  const spanName = `queue.send.${normalizeSlug(serviceSlugFromSrn(frozenSpec.to))}`

  const send = fn(spanName)(function* (
    binding: QueueSendBinding<QueueWireMessage>,
    objSrn: ObjSrn,
    payload: unknown,
    options?: QueueSendOptions
  ) {
    if (!allowed.has(objSrn)) {
      return yield* Effect.fail(
        HeraError.badRequest("Undeclared queue object SRN", {
          fields: { to: frozenSpec.to, obj: objSrn },
        })
      )
    }
    const wire: QueueWireMessage =
      wireEnvelope === undefined
        ? { obj: objSrn, payload }
        : { obj: objSrn, envelope: wireEnvelope, payload }

    yield* Effect.tryPromise({
      try: () => binding.send(wire, options),
      catch: (cause) =>
        HeraError.internal("Queue send failed", {
          fields: { to: frozenSpec.to, obj: objSrn },
          cause,
        }),
    })
  }) as unknown as QueueClient<D>["send"]

  return Object.freeze({
    client: frozenSpec,
    send,
  })
}
