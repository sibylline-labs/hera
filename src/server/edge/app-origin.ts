/**
 * An origin exactly as a browser sends it, so that two are compared byte for byte.
 *
 * Invariants:
 *  - It is `https://` and a named host of two labels or more, with a port if it has one. A pattern, a
 *    path, a trailing slash, an address and a capital letter are none of it.
 *  - A page on a developer's own machine is `http://localhost` or `http://127.0.0.1`. It has the shape
 *    of an origin, and whoever takes one decides whether it may pass.
 */
import * as Schema from "effect/Schema"

const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
const PORT = "(?::[1-9][0-9]{0,4})?"
/** The last label starts with a letter, so an IPv4 address is not a name. */
const PUBLIC = `https://(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?${PORT}`
const LOOPBACK = `http://(?:localhost|127\\.0\\.0\\.1)${PORT}`
/** `https://`, a host name of 253 characters and a port. */
const MAX_LENGTH = 267

export const AppOrigin = Schema.String.check(
  Schema.isMaxLength(MAX_LENGTH),
  Schema.isPattern(new RegExp(`^(?:${PUBLIC}|${LOOPBACK})$`, "u"))
).pipe(Schema.brand("AppOrigin"))
export type AppOrigin = typeof AppOrigin.Type

/** Whether an origin is a page on the developer's own machine. */
export const isLoopbackOrigin = (origin: AppOrigin): boolean => origin.startsWith("http://")
