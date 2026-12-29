import { serialize } from "node:v8";

/**
 * Hibernatable WebSockets for the in-memory Durable Object, with the platform behaviour code trips on:
 *  - a socket the object closed stays listed by `getWebSockets`, and goes on delivering frames, until
 *    its close handler has run;
 *  - `send` after `close` throws, a repeated `close` does not, and a reserved code or a long reason does;
 *  - an attachment is copied on both ways, so nothing in memory survives a wake;
 *  - the edge pair answers without calling the object.
 */

const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const ATTACHMENT_MAX_BYTES = 16_384;
const EDGE_MAX_BYTES = 2_048;
const RESERVED_CODES: ReadonlySet<number> = new Set([1004, 1005, 1006, 1015]);

/** What a Durable Object that takes sockets declares; `bind` accepts any object with them. */
export interface TestSocketHandler {
  webSocketMessage?(ws: WebSocket, data: string | ArrayBuffer): unknown;
  webSocketClose?(ws: WebSocket, code: number, reason: string, wasClean: boolean): unknown;
  webSocketError?(ws: WebSocket, error: unknown): unknown;
}

export interface TestSocketClosure {
  readonly code: number;
  readonly reason: string;
}

/** The connecting end of a test socket. Each method settles once the object's handler has run. */
export interface TestSocketClient {
  /** Every frame the object (or its edge pair) sent, in order. */
  readonly received: ReadonlyArray<string | ArrayBuffer>;
  /** `received`, each parsed as JSON. */
  readonly frames: () => ReadonlyArray<unknown>;
  /** How the object ended the socket, or `null` while it has not. */
  readonly closed: TestSocketClosure | null;
  readonly send: (data: string | ArrayBuffer) => Promise<void>;
  readonly close: (code?: number, reason?: string) => Promise<void>;
  /** Ends the connection the way a network failure does: the object's `webSocketError` runs. */
  readonly fail: (error: unknown) => Promise<void>;
}

export interface TestSocketPair {
  readonly client: TestSocketClient;
  /** Hand this to the object, as `new WebSocketPair()[1]`. */
  readonly server: WebSocket;
}

/** The sockets of one test object, on `TestDurableObjectHarness.sockets`. */
export interface TestDurableObjectSockets {
  /** Sends what clients do to `handler`. Bind a new instance over the same state for a wake from hibernation. */
  readonly bind: (handler: object) => void;
  /** Runs the object's `webSocketClose` for each socket the object itself closed. */
  readonly settle: () => Promise<void>;
}

class TestServerSocket {
  readyState = OPEN;
  readonly received: Array<string | ArrayBuffer> = [];
  closure: TestSocketClosure | null = null;
  hub: TestSocketHub | undefined;
  tags: ReadonlyArray<string> = [];
  private attachment: unknown = null;

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== OPEN) throw new TypeError("Can't call WebSocket send() after close().");
    this.received.push(data);
  }

  close(code: number = 1000, reason: string = ""): void {
    if (!Number.isInteger(code) || code < 1000 || code > 4999 || RESERVED_CODES.has(code)) {
      throw new DOMException(`Invalid WebSocket close code: ${code}.`, "InvalidAccessError");
    }
    if (new TextEncoder().encode(reason).byteLength > 123) {
      throw new DOMException("WebSocket close reason must not be longer than 123 bytes when UTF-8 encoded.", "SyntaxError");
    }
    if (this.closure !== null || this.readyState === CLOSED) return;
    this.closure = { code, reason };
    // Answering a close the client started; its handler is already running.
    if (this.readyState === CLOSING) return;
    this.readyState = CLOSING;
    this.hub?.closing.push(this);
  }

  serializeAttachment(value: unknown): void {
    const size = serialize(value).byteLength;
    if (size > ATTACHMENT_MAX_BYTES) {
      throw new Error(`A WebSocket 'attachment' cannot be larger than ${ATTACHMENT_MAX_BYTES} bytes.'attachment' was ${size} bytes.`);
    }
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
}

const asWebSocket = (socket: TestServerSocket): WebSocket => socket as unknown as WebSocket;

/** The platform half: what `state` exposes to the object, and what clients drive. */
export class TestSocketHub implements TestDurableObjectSockets {
  readonly closing: Array<TestServerSocket> = [];
  private readonly accepted = new Set<TestServerSocket>();
  private handler: TestSocketHandler = {};
  private edge: WebSocketRequestResponsePair | null = null;

  bind(handler: object): void {
    this.handler = handler as TestSocketHandler;
  }

  async settle(): Promise<void> {
    for (let ws = this.closing.shift(); ws !== undefined; ws = this.closing.shift()) {
      const { code, reason } = ws.closure!;
      await this.end(ws, () => this.handler.webSocketClose?.(asWebSocket(ws), code, reason, true));
    }
  }

  /** `state.abort`: every connection drops and the edge pair with it, and no handler runs. */
  drop(): void {
    for (const ws of this.accepted) {
      ws.readyState = CLOSED;
      ws.closure ??= { code: 1006, reason: "" };
    }
    this.accepted.clear();
    this.closing.length = 0;
    this.edge = null;
  }

  /** A frame sent before the client learned of the object's close still reaches the object. */
  async deliver(ws: TestServerSocket, data: string | ArrayBuffer): Promise<void> {
    if (!this.accepted.has(ws)) return;
    if (ws.readyState === OPEN && data === this.edge?.request) {
      ws.received.push(this.edge.response);
      return;
    }
    await this.handler.webSocketMessage?.(asWebSocket(ws), data);
  }

  async disconnect(ws: TestServerSocket, code: number, reason: string): Promise<void> {
    if (!this.accepted.has(ws) || ws.readyState !== OPEN) return;
    ws.readyState = CLOSING;
    await this.end(ws, () => this.handler.webSocketClose?.(asWebSocket(ws), code, reason, true));
  }

  async fail(ws: TestServerSocket, error: unknown): Promise<void> {
    if (!this.accepted.has(ws) || ws.readyState !== OPEN) return;
    ws.readyState = CLOSED;
    await this.end(ws, () => this.handler.webSocketError?.(asWebSocket(ws), error));
  }

  /** Runs the handler with the socket still listed, then forgets it. */
  private async end(ws: TestServerSocket, handle: () => unknown): Promise<void> {
    try {
      await handle();
    } finally {
      ws.readyState = CLOSED;
      this.accepted.delete(ws);
    }
  }

  /** The members of `DurableObjectState` that sockets use. */
  readonly state = {
    acceptWebSocket: (socket: WebSocket, tags: ReadonlyArray<string> = []): void => {
      const ws = socket as unknown as TestServerSocket;
      if (tags.length > 10) throw new Error("a Hibernatable WebSocket cannot have more than 10 tags");
      for (const tag of tags) {
        if (tag.length > 256) throw new Error(`"${tag}" is longer than the max tag length (256 characters).`);
      }
      if (ws.hub !== undefined) throw new Error("Tried to acceptWebSocket() a socket that was already accepted");
      ws.hub = this;
      ws.tags = [...new Set(tags)];
      this.accepted.add(ws);
    },
    getWebSockets: (tag?: string): Array<WebSocket> =>
      [...this.accepted].filter((ws) => tag === undefined || ws.tags.includes(tag)).map(asWebSocket),
    getTags: (socket: WebSocket): Array<string> => [...(socket as unknown as TestServerSocket).tags],
    setWebSocketAutoResponse: (pair?: WebSocketRequestResponsePair): void => {
      if (pair !== undefined && new TextEncoder().encode(pair.request).byteLength > EDGE_MAX_BYTES) {
        throw new RangeError(`Request cannot be larger than ${EDGE_MAX_BYTES} bytes.`);
      }
      this.edge = pair ?? null;
    },
    getWebSocketAutoResponse: (): WebSocketRequestResponsePair | null => this.edge,
  };
}

/** Two ends of a test socket, for an object whose state came from `makeTestDurableObjectState`. */
export function makeTestSocketPair(): TestSocketPair {
  const ws = new TestServerSocket();
  const hub = (): TestSocketHub => {
    if (ws.hub === undefined) throw new Error("The object has not accepted this test socket");
    return ws.hub;
  };
  const client: TestSocketClient = {
    received: ws.received,
    frames: () => ws.received.map((data) => JSON.parse(String(data)) as unknown),
    get closed() {
      return ws.closure;
    },
    send: async (data) => hub().deliver(ws, data),
    close: async (code = 1000, reason = "") => hub().disconnect(ws, code, reason),
    fail: async (error) => hub().fail(ws, error),
  };
  return { client, server: asWebSocket(ws) };
}

/** Defines the workerd global an edge pair is built with, where the runtime has none. */
export function installSocketGlobals(): void {
  const scope = globalThis as { WebSocketRequestResponsePair?: unknown };
  scope.WebSocketRequestResponsePair ??= class {
    constructor(
      readonly request: string,
      readonly response: string,
    ) {}
  };
}
