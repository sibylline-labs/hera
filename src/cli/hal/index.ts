import { type HalLinks, type HalResponse, type ShapeHalOptions, shapeHalResponse } from "../../core/hal/index.js";

export * from "./argv.js";
export * from "./resolve.js";

/**
 * A verb's result for output: with `--json`, `payload` plus its shaped `_links`; for human output,
 * `payload` unchanged (links are steering for agents, not text for people).
 */
export function halRespond<P extends object>(
  ctx: { readonly isJson: boolean },
  payload: P,
  links: HalLinks | undefined,
  options: ShapeHalOptions = {},
): P | HalResponse<Omit<P, "_links">> {
  return ctx.isJson ? shapeHalResponse(payload, links, options) : payload;
}
