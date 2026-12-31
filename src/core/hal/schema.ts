/**
 * The HAL steering wire: the `_links` object a response carries so an agent or a person can see
 * what to do next. Links are data. An action link names a tool or verb and its arguments, never a
 * command string, so a follower can check it against an allowlist before running anything.
 */

import * as Schema from "effect/Schema"

/** How many links a response carries: every link, only `next` / `auth`, or none on success. */
export const LinksModeSchema = Schema.Literals(["full", "next", "none"])
export type LinksMode = typeof LinksModeSchema.Type

/** A verb: space-separated words of letters, digits, `.`, `_`, `:` and `-` (`deploy`, `yak issue`). */
export const HAL_VERB_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*(?: [A-Za-z0-9][A-Za-z0-9._:-]*)*$/u

/** A namespaced extension rel: `<namespace>:<name>` (`acme:skill`). */
export const HAL_NAMESPACED_REL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/u

const Verb = Schema.String.pipe(Schema.check(Schema.isPattern(HAL_VERB_PATTERN)))
const Rel = Schema.String.pipe(Schema.check(Schema.isPattern(HAL_NAMESPACED_REL_PATTERN)))
const optionalString = Schema.optional(Schema.String)

/** A plain hyperlink: a document, page or endpoint to read. */
export const HalHrefLinkSchema = Schema.Struct({
  href: Schema.String,
  title: optionalString,
  why: optionalString,
  method: optionalString,
})
export type HalHrefLink = typeof HalHrefLinkSchema.Type

/**
 * A structured invocation: a `tool` (an MCP tool name) or a `verb` (a CLI verb) with `args`, or an
 * `href`. Never shell text: `verb` fails decode on any character outside `HAL_VERB_PATTERN`.
 */
export const HalActionLinkSchema = Schema.Struct({
  tool: optionalString,
  verb: Schema.optional(Verb),
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  href: optionalString,
  why: optionalString,
  name: optionalString,
})
export type HalActionLink = typeof HalActionLinkSchema.Type

/** Where to get the credential the next call needs, and which scopes it must carry. */
export const HalAuthLinkSchema = Schema.Struct({
  href: Schema.String,
  scopes: Schema.optional(Schema.Array(Schema.String)),
  why: optionalString,
  kind: optionalString,
})
export type HalAuthLink = typeof HalAuthLinkSchema.Type

/** Any one link: an extension rel may carry either shape. */
export const HalLinkSchema = Schema.Union([HalActionLinkSchema, HalHrefLinkSchema])
export type HalLink = HalActionLink | HalHrefLink

/**
 * The typed standard rels, plus namespaced extension rels (`acme:skill`). Decoding strips any
 * other key, so an unrecognised rel never reaches a follower.
 */
export const HalLinksSchema = Schema.StructWithRest(
  Schema.Struct({
    self: Schema.optional(HalHrefLinkSchema),
    docs: Schema.optional(HalHrefLinkSchema),
    next: Schema.optional(HalActionLinkSchema),
    auth: Schema.optional(HalAuthLinkSchema),
    support: Schema.optional(HalHrefLinkSchema),
  }),
  [Schema.Record(Rel, HalLinkSchema)],
)

/** The standard rels, each optional. */
export interface HalStandardLinks {
  readonly self?: HalHrefLink | undefined
  readonly docs?: HalHrefLink | undefined
  readonly next?: HalActionLink | undefined
  readonly auth?: HalAuthLink | undefined
  readonly support?: HalHrefLink | undefined
}

/** A namespaced extension rel key. */
export type HalNamespacedRel = `${string}:${string}`

/** `_links`: the standard rels plus any namespaced extension rels. */
export type HalLinks = HalStandardLinks & {
  readonly [rel: HalNamespacedRel]: HalLink | undefined
}

/** Options for `shapeHalLinks` / `shapeHalResponse`. */
export interface ShapeHalOptions {
  /** Default `"full"`. */
  readonly mode?: LinksMode | undefined
  /** The response reports a failure: in `"none"` mode it keeps `next` and `auth`. */
  readonly isError?: boolean | undefined
  /** With `isError` in `"none"` mode, drop every link. */
  readonly suppressErrorLinks?: boolean | undefined
}

/** A response with its shaped `_links`; `_links` is absent, never `{}`, when no link survives. */
export type HalResponse<P extends object> = P & { readonly _links?: HalLinks }
