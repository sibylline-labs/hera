import { sha256Hex } from "./sha256.js"
import type { OperationRow } from "./store.js"
import { HeraOperationFatalError } from "./types.js"

/** A payload of this many bytes or more is stored as its digest and chunks. */
const SPLIT_INPUT_BYTES = 2_048
/** Under the 2 MB one SQLite value may hold on a Durable Object. */
const CHUNK_BYTES = 1_048_576

const encoder = new TextEncoder()

/** A payload's canonical JSON as it is stored: its text, or from 2 KiB its digest and bytes. */
export interface OperationInput {
  readonly text: string
  readonly split: { readonly digest: string; readonly bytes: Uint8Array } | null
}

export function toOperationInput(text: string): OperationInput {
  const bytes = encoder.encode(text)
  return { text, split: bytes.byteLength < SPLIT_INPUT_BYTES ? null : { digest: sha256Hex(bytes), bytes } }
}

/** Whether `row` stores this payload. A row holding its text inline is compared by the text, whatever its size. */
export function isSameInput(row: OperationRow, input: OperationInput): boolean {
  return row.payloadDigest === null ? row.payloadJson === input.text : row.payloadDigest === input.split?.digest
}

/** Writes the chunks of an operation's input, in the transaction that inserts its row. */
export function writeInputChunks(sql: SqlStorage, channel: string, id: string, bytes: Uint8Array): void {
  // Code that knows no chunks can have deleted an earlier row of this id without them.
  sql.exec("DELETE FROM _hera_operation_input_chunks WHERE channel = ? AND op_id = ?", channel, id).toArray()
  for (let seq = 0; seq * CHUNK_BYTES < bytes.byteLength; seq += 1) {
    sql
      .exec(
        "INSERT INTO _hera_operation_input_chunks (channel, op_id, seq, data) VALUES (?, ?, ?, ?)",
        channel,
        id,
        seq,
        bytes.slice(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES)
      )
      .toArray()
  }
}

/** The stored payload's JSON. Throws `HeraOperationFatalError` when its chunks do not match its digest. */
export function readInput(sql: SqlStorage, row: OperationRow): string {
  if (row.payloadDigest === null) return row.payloadJson
  const chunks = sql
    .exec("SELECT data FROM _hera_operation_input_chunks WHERE channel = ? AND op_id = ? ORDER BY seq", row.channel, row.id)
    .toArray()
    .map((chunk) => new Uint8Array(chunk.data as ArrayBuffer))
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (sha256Hex(bytes) !== row.payloadDigest) {
    throw new HeraOperationFatalError({ reason: "The stored payload does not match its digest" })
  }
  return new TextDecoder().decode(bytes)
}
