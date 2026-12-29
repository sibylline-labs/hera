import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import type { HeraCtx } from "../../core/context/index.js"
import { HeraError } from "../../core/errors/index.js"
import type { RequestId } from "../../core/schema/index.js"
import { decodeQueueMessage } from "./decode.js"
import { sharedRequestId } from "./invocation.js"
import type {
  HeraQueueDecoded,
  HeraQueueError,
  HeraQueueInvalidMessage,
  HeraQueueMessage,
  HeraQueueMessageTrace,
} from "./types.js"
import type {
  HeraQueueGroupSpec,
  HeraQueueMessageSpec,
  HeraQueueSettleableMessage,
} from "./unit-types.js"

/** Messages that share one handler run and one outcome. */
export interface QueueUnit {
  readonly messages: ReadonlyArray<HeraQueueSettleableMessage>
  readonly run: Effect.Effect<void, HeraQueueError, HeraCtx>
  /** The producers' request id, when the unit's traced messages share one. */
  readonly requestId?: RequestId | undefined
  /** Set on the unit of a message whose body failed decode. */
  readonly invalid?: HeraQueueInvalidMessage | undefined
  /** True when no handler took the invalid message, so its decode line is the only one to write. */
  readonly unhandled?: boolean
}

type TracedMessage = HeraQueueMessageTrace & { readonly id: string }

/**
 * Splits a batch into units in arrival order. Total: a decode or a `groupBy` that throws becomes a
 * unit of that one message, which dies with the error when it runs.
 */
export function planUnits<Env, S extends Schema.Top | undefined, E extends HeraQueueError>(
  spec: HeraQueueMessageSpec<S, Env, E> | HeraQueueGroupSpec<S, Env, E>,
  queue: string,
  batch: ReadonlyArray<HeraQueueSettleableMessage>,
  env: Env
): { readonly units: ReadonlyArray<QueueUnit>; readonly traced: ReadonlyArray<TracedMessage> } {
  type Decoded = HeraQueueMessage<HeraQueueDecoded<S>>
  const units: Array<QueueUnit> = []
  const traced: Array<TracedMessage> = []
  const groups = new Map<string, { readonly raws: Array<HeraQueueSettleableMessage>; readonly messages: Array<Decoded> }>()

  const add = (raw: HeraQueueSettleableMessage): void => {
    const decoded = decodeQueueMessage<HeraQueueDecoded<S>>(spec.schema, raw)
    const message = decoded.message
    traced.push(message)
    if (!decoded.valid) {
      const { onInvalid } = spec
      units.push({
        messages: [raw],
        requestId: sharedRequestId([message]),
        invalid: decoded.message,
        unhandled: onInvalid === undefined,
        run:
          onInvalid === undefined
            ? Effect.fail(HeraError.badRequest("Queue message failed decode"))
            : Effect.suspend(() => onInvalid(decoded.message, env)),
      })
      return
    }
    if (spec.settle === "message") {
      units.push({
        messages: [raw],
        requestId: sharedRequestId([message]),
        run: Effect.suspend(() => spec.handler(decoded.message, env)),
      })
      return
    }
    const key = spec.groupBy(decoded.message)
    const open = groups.get(key)
    if (open !== undefined) {
      open.raws.push(raw)
      open.messages.push(decoded.message)
      return
    }
    const raws = [raw]
    const messages = [decoded.message]
    groups.set(key, { raws, messages })
    units.push({
      messages: raws,
      get requestId() {
        return sharedRequestId(messages)
      },
      run: Effect.suspend(() => spec.handler({ queue, key, messages }, env)),
    })
  }

  for (const raw of batch) {
    try {
      add(raw)
    } catch (error) {
      units.push({ messages: [raw], run: Effect.die(error) })
    }
  }
  return { units, traced }
}
