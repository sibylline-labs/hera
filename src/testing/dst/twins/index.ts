/**
 * `@sibylline-labs/hera/testing/dst/twins`: simulated third parties for suites on the simulation kernel. A
 * twin answers the calls a production adapter makes and misbehaves by seed. Pure JavaScript with no
 * `node:*`, `cloudflare:workers` or effect import, and it makes no network call.
 */
export * from "./card-issuer.js";
export * from "./external-entity.js";
export { makeMerchantCheckoutTwin, type MerchantCheckoutTwin } from "./merchant/index.js";
export type { PageToolAnswer, TwinPage, TwinPageElement, TwinPageSnapshot } from "./merchant/page.js";
export type { CatalogItem, MerchantCheckoutTwinOptions, MerchantFault, MerchantOrder, OrderLine } from "./merchant/types.js";
export type { MerchantUcp, TwinFetch, UcpToolAnswer, UcpToolResult } from "./merchant/ucp.js";
export * from "./money-rail.js";
export type { Money, TwinDelay, TwinOptions } from "./shared.js";
export type { TwinDelivery, TwinWebhooks } from "./webhooks.js";
