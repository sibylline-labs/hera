/**
 * Pure `_links` shaping for a `LinksMode` budget. Neither function mutates its input.
 *
 * | mode     | success              | `isError`                                       |
 * |----------|----------------------|-------------------------------------------------|
 * | `full`   | every defined rel    | every defined rel                               |
 * | `next`   | `next`, `auth`       | `next`, `auth`                                  |
 * | `none`   | no `_links`          | `next`, `auth` (none with `suppressErrorLinks`) |
 *
 * A shaped set with no link left is `undefined`, so a response omits `_links` rather than carry `{}`.
 */

import type { HalLinks, HalResponse, ShapeHalOptions } from "./schema.js"

function defined(links: HalLinks): HalLinks | undefined {
  const out: Record<string, unknown> = {}
  for (const [rel, link] of Object.entries(links)) {
    if (link !== undefined) out[rel] = link
  }
  return Object.keys(out).length === 0 ? undefined : (out as HalLinks)
}

function steering(links: HalLinks): HalLinks | undefined {
  return defined({ next: links.next, auth: links.auth })
}

/** The links `options` allows, or `undefined` when none survives. */
export function shapeHalLinks(
  links: HalLinks | undefined,
  options: ShapeHalOptions = {},
): HalLinks | undefined {
  if (links === undefined) return undefined
  const mode = options.mode ?? "full"
  if (mode === "full") return defined(links)
  if (mode === "next") return steering(links)
  if (options.isError === true && options.suppressErrorLinks !== true) return steering(links)
  return undefined
}

/**
 * A new object: `payload` with the shaped links on `_links`. Any `_links` already on `payload` is
 * replaced, and dropped when no link survives.
 */
export function shapeHalResponse<P extends object>(
  payload: P,
  links: HalLinks | undefined,
  options: ShapeHalOptions = {},
): HalResponse<Omit<P, "_links">> {
  const { _links: _replaced, ...rest } = payload as P & { readonly _links?: unknown }
  const shaped = shapeHalLinks(links, options)
  return (shaped === undefined ? rest : { ...rest, _links: shaped }) as HalResponse<Omit<P, "_links">>
}
