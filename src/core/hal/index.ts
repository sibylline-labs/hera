import type { Result } from "effect"
import { decodeResult } from "../schema/index.js"
import type { HeraSchemaError } from "../schema/index.js"
import { HAL_DEFAULT_LINKS_MODE, HAL_LINKS_MODE_HEADER, parseLinksMode } from "./mode.js"
import { resolveHalNext } from "./resolve.js"
import { type HalLinks, HalLinksSchema } from "./schema.js"
import { shapeHalLinks, shapeHalResponse } from "./shape.js"

export * from "./schema.js"
export * from "./mode.js"
export * from "./shape.js"
export * from "./resolve.js"

/** `unknown` (a parsed body's `_links`) as `HalLinks`: unrecognised rels stripped, bad links refused. */
export function decodeHalLinks(input: unknown): Result.Result<HalLinks, HeraSchemaError> {
  return decodeResult(HalLinksSchema, input) as Result.Result<HalLinks, HeraSchemaError>
}

/**
 * `HeraHal`: HAL steering for MCP tools, HTTP routes and CLI `--json` output. One `_links`
 * contract (`self`, `docs`, `next`, `auth`, `support`, namespaced extension rels), shaped to the
 * caller's `LinksMode` budget.
 */
export const HeraHal = {
  shapeResponse: shapeHalResponse,
  shapeLinks: shapeHalLinks,
  decodeLinks: decodeHalLinks,
  resolveNext: resolveHalNext,
  parseLinksMode,
  LINKS_MODE_HEADER: HAL_LINKS_MODE_HEADER,
  DEFAULT_LINKS_MODE: HAL_DEFAULT_LINKS_MODE,
} as const
