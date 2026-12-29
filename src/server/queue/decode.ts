import type * as Schema from "effect/Schema"
import { HeraSchema } from "../../core/schema/index.js"
import type {
  HeraQueueBatch,
  HeraQueueBatchInput,
  HeraQueueDecodeIssue,
  HeraQueueInvalidMessage,
  HeraQueueMessage,
  HeraQueueMessageInput,
} from "./types.js"
import { unwrapTraceEnvelope } from "./trace-envelope.js"

const issueKey = (key: PropertyKey): string | number =>
  typeof key === "symbol" ? String(key) : key

/** One decoded message, or the invalid one its body made. */
export type HeraQueueDecodedMessage<A> =
  | { readonly valid: true; readonly message: HeraQueueMessage<A> }
  | { readonly valid: false; readonly message: HeraQueueInvalidMessage }

/** Decodes one message's body. A body that fails decode is `valid: false` with its structural issues. */
export function decodeQueueMessage<A>(
  schema: Schema.Top | undefined,
  input: HeraQueueMessageInput
): HeraQueueDecodedMessage<A> {
  const { body, ...trace } = unwrapTraceEnvelope(input.body)
  const meta = { id: input.id, timestamp: input.timestamp, attempts: input.attempts, ...trace }
  if (schema === undefined) {
    return { valid: true, message: { ...meta, body: body as A } }
  }
  const result = HeraSchema.decodeResult(schema, body)
  if (result._tag === "Success") {
    return { valid: true, message: { ...meta, body: result.success as A } }
  }
  const issues: Array<HeraQueueDecodeIssue> = result.failure.issues.map((issue) => ({
    path: issue.path.map(issueKey),
    code: issue.code,
  }))
  return { valid: false, message: { ...meta, body, issues } }
}

/**
 * Splits a batch into decoded messages and invalid ones. Total: a body that fails decode is
 * moved to `invalid` with its structural issues, never failing the batch.
 */
export function decodeQueueBatch<A>(
  schema: Schema.Top | undefined,
  input: HeraQueueBatchInput
): HeraQueueBatch<A> {
  const messages: Array<HeraQueueMessage<A>> = []
  const invalid: Array<HeraQueueInvalidMessage> = []
  for (const raw of input.messages) {
    const decoded = decodeQueueMessage<A>(schema, raw)
    if (decoded.valid) messages.push(decoded.message)
    else invalid.push(decoded.message)
  }
  return { queue: input.queue, messages, invalid }
}
