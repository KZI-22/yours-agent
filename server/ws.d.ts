/** Minimal `ws` declarations for speech clients, the browser bridge and tests. */

declare module "ws" {
  import { EventEmitter } from "node:events";

  interface ClientOptions {
    headers?: Record<string, string>;
    handshakeTimeout?: number;
    maxPayload?: number;
  }

  interface ServerOptions {
    noServer?: boolean;
    port?: number;
    host?: string;
    maxPayload?: number;
  }

  interface IncomingMessage {
    headers: Record<string, string | string[] | undefined>;
  }

  interface ServerResponse {
    statusCode?: number;
    headers?: Record<string, string | string[] | undefined>;
  }

  class WebSocket extends EventEmitter {
    static readonly OPEN: number;
    constructor(address: string | URL, options?: ClientOptions);
    readyState: number;
    bufferedAmount: number;
    ping(): void;
    on(event: "pong", listener: () => void): this;
    send(data: Uint8Array | string, callback?: (error?: Error) => void): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    on(event: "open", listener: () => void): this;
    on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    on(event: "close", listener: (code: number, reason: Buffer) => void): this;
    on(event: "unexpected-response", listener: (request: unknown, response: ServerResponse) => void): this;
  }

  class WebSocketServer extends EventEmitter {
    constructor(options?: ServerOptions, callback?: () => void);
    handleUpgrade(request: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer, callback: (socket: WebSocket) => void): void;
    address(): { port: number } | string | null;
    close(callback?: (error?: Error) => void): void;
    on(event: "connection", listener: (socket: WebSocket, request: IncomingMessage) => void): this;
    on(event: "listening", listener: () => void): this;
    on(event: "error", listener: (error: Error) => void): this;
  }

  export { WebSocketServer };
  export default WebSocket;
}
