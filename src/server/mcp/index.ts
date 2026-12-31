import { HeraMcpCall } from "./call.js"
import { refusal, ToolRefusal } from "./refusal.js"
import { serve } from "./serve.js"

export { HeraMcpCall } from "./call.js"
export { type HeraMcpRefusalOptions, refusal as heraMcpRefusal, ToolRefusal as HeraMcpToolRefusal } from "./refusal.js"
export {
  type HeraMcpHandler,
  type HeraMcpOptions,
  type HeraMcpRequest,
  MCP_MAX_BODY_BYTES,
  serve as serveHeraMcp,
} from "./serve.js"
export { CURRENT_VERSION as MCP_CURRENT_VERSION, OLDER_VERSIONS as MCP_OLDER_VERSIONS } from "./versions.js"

/**
 * The sessionless MCP namespace (`@sibylline-labs/hera/mcp`): `serve` answers the current protocol
 * and the three older ones without a session, `Call` hands a tool the request as sent, `refusal`
 * maps a `HeraError` to the typed `ToolRefusal` a tool fails with. `serve` names Effect AI's `Toolkit`
 * and `Tool` types, which Effect marks unstable.
 *
 * @stability unstable
 */
export const HeraMcp = { serve, Call: HeraMcpCall, ToolRefusal, refusal } as const
