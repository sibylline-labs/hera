import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { HeraSchema } from "../../../core/schema/index.js"
import { utf8Bytes } from "../outbox/send-chunks.js"
import type { HeraSocketFrame, HeraSocketInbound } from "./types.js"

/** Why a text frame was refused. These words are all a client or a log learns. */
export type FrameRefusal = "not_json" | "unlisted" | "malformed"

export type InboundFrame<A, R> =
  | { readonly kind: "binary" }
  | { readonly kind: "oversize" }
  /** `name` is set only when it is a declared one, so it is never the client's own text. */
  | { readonly kind: "refused"; readonly reason: FrameRefusal; readonly name?: string }
  | { readonly kind: "frame"; readonly name: string; readonly frame: unknown; readonly handle: HeraSocketFrame<unknown, A, R>["handle"] }

/** Builds the reader of one allowlist. The size is checked before the text is parsed. */
export function makeInboundReader<Frames, A, R>(options: {
  readonly inbound: HeraSocketInbound<Frames, A, R> | undefined
  readonly discriminator: string
  readonly maxFrameBytes: number
}): (data: string | ArrayBuffer) => InboundFrame<A, R> {
  const { discriminator, maxFrameBytes } = options
  const kinds = new Map(
    Object.entries<HeraSocketFrame<any, A, R>>(options.inbound ?? {}).map(([name, { schema, handle }]) => [
      name,
      { handle, decode: HeraSchema.decodeResultStrict(Schema.toCodecJson(schema)) },
    ])
  )

  return (data) => {
    if (typeof data !== "string") return { kind: "binary" }
    if (data.length > maxFrameBytes || utf8Bytes(data) > maxFrameBytes) return { kind: "oversize" }
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return { kind: "refused", reason: "not_json" }
    }
    const name =
      typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)[discriminator] : undefined
    const kind = typeof name === "string" ? kinds.get(name) : undefined
    if (typeof name !== "string" || kind === undefined) return { kind: "refused", reason: "unlisted" }
    const decoded = kind.decode(parsed)
    return Result.isSuccess(decoded)
      ? { kind: "frame", name, frame: decoded.success, handle: kind.handle }
      : { kind: "refused", reason: "malformed", name }
  }
}
