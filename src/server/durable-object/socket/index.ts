import { HERA_SOCKET_DEFAULT_MAX_FRAME_BYTES, makeHeraDurableSocket } from "./durable-socket.js"
import {
  HERA_SOCKET_ATTACHMENT_UNREADABLE,
  HERA_SOCKET_ERRORED,
  HERA_SOCKET_FRAME_REFUSED,
  HERA_SOCKET_HANDLER_FAILED,
} from "./log.js"

export * from "./types.js"

/** `HeraDurableSocket` namespace: hibernating WebSockets for a Durable Object (`make`). */
export const HeraDurableSocket = {
  make: makeHeraDurableSocket,
  DEFAULT_MAX_FRAME_BYTES: HERA_SOCKET_DEFAULT_MAX_FRAME_BYTES,
  FRAME_REFUSED_EVENT: HERA_SOCKET_FRAME_REFUSED,
  ATTACHMENT_UNREADABLE_EVENT: HERA_SOCKET_ATTACHMENT_UNREADABLE,
  HANDLER_FAILED_EVENT: HERA_SOCKET_HANDLER_FAILED,
  ERRORED_EVENT: HERA_SOCKET_ERRORED,
} as const
