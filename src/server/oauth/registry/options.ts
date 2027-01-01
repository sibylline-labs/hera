import type * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import type { HeraDoJurisdiction } from "../../durable-object/types.js"
import type { HeraKeyedDurableObjectOptions } from "../../durable-object/keyed-do.js"
import type { AppOrigin } from "../../edge/app-origin.js"

/** Why an app's contact is written to when nobody asked for a code. */
export type HeraClientNoticeKind = "quota" | "suspended"
export interface HeraClientNotice<Details> {
  readonly kind: HeraClientNoticeKind
  readonly clientId: string
  readonly details: Details
}

/** The two classes' bindings, and where both live. */
export interface HeraClientObjects {
  readonly registry: DurableObjectNamespace<any>
  readonly grants: DurableObjectNamespace<any>
  /** Where the objects live for good. An object named in another jurisdiction is another object. */
  readonly jurisdiction: HeraDoJurisdiction
}

export interface HeraClientRegistryOptions<Env, Details, Quota extends string, Encoded> extends HeraKeyedDurableObjectOptions<string> {
  readonly service: string
  /**
   * What an owner says of an app: closed and bounded, its origins included. It is sent encoded, and stored as
   * JSON of that. Let it take only what JSON keeps (`Schema.Finite`, not `Schema.Number`): what would not
   * decode again is refused, but a change that still decodes is not seen. The object answers it decoded, so
   * that form must be one RPC can carry: plain data or a `Date`, and no class of your own.
   */
  readonly details: Schema.Codec<Details, Encoded>
  /** The address a contact code belongs to. A change of it has to be confirmed again. */
  readonly contactOf: (details: Details) => string
  /** The origins a page of this app calls from. Empty for an app that calls from its own server. */
  readonly originsOf: (details: Details) => ReadonlyArray<AppOrigin>
  /** Whether an update may replace `before` by `after` (default: any). A refusal is `details_fixed`. */
  readonly mayReplace?: ((before: Details, after: Details) => boolean) | undefined
  /** The most calls of each kind in one UTC day. */
  readonly quotas: Readonly<Record<Quota, number>>
  readonly objects: (env: Env) => HeraClientObjects
  /**
   * The key that hashes contact codes: 32 characters or more. Unset or shorter, no code is made or taken.
   * A code is short, so its hash under a key that leaked with it is soon undone.
   */
  readonly otpKey: (env: Env) => Redacted.Redacted<string> | undefined
  /** Tells the contact. It runs from a job, which tries a failed one again each hour for a day. */
  readonly sendNotice: (notice: HeraClientNotice<Details>, env: Env) => Effect.Effect<void, unknown>
  /** The most contact codes one app may be sent in an hour (default 10). Each allows five guesses. */
  readonly codesPerHour?: number | undefined
}

/** Throws `RangeError` for a quota or a limit that is not a positive whole number. */
export function assertLimits(quotas: Readonly<Record<string, number>>, codesPerHour: number): void {
  for (const [name, most] of [...Object.entries(quotas), ["codesPerHour", codesPerHour] as const]) {
    if (!Number.isSafeInteger(most) || most <= 0) throw new RangeError(`ClientRegistry: ${name} must be a positive whole number`)
  }
}
