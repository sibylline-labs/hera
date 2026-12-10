/**
 * Reading a caller's `LinksMode`: an `X-Links-Mode` header, a `--links` flag or a tool argument.
 */

import type { LinksMode } from "./schema.js"

/** The request header a caller sets to choose its links budget. */
export const HAL_LINKS_MODE_HEADER = "X-Links-Mode"

/** The mode a caller gets when it names none. */
export const HAL_DEFAULT_LINKS_MODE: LinksMode = "full"

const MODES: ReadonlySet<string> = new Set<LinksMode>(["full", "next", "none"])

/**
 * The mode `raw` names, ignoring case and surrounding space. Absent or empty is the default
 * (`"full"`); an unknown value is `undefined`, for the caller to refuse (400, exit 2) rather than
 * fall back.
 */
export function parseLinksMode(raw: string | null | undefined): LinksMode | undefined {
  const value = raw?.trim().toLowerCase() ?? ""
  if (value === "") return HAL_DEFAULT_LINKS_MODE
  return MODES.has(value) ? (value as LinksMode) : undefined
}
