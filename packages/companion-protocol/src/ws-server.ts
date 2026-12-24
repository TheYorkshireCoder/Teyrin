import { createHash } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

export interface CompanionWebSocketConnection<Context = unknown> {
  readonly context: Context;
  readonly isOpen: boolean;
  sendText(text: string): void;
  sendJson(value: unknown): void;
  ping(): void;
  close(code?: number, reason?: string): void;
}

export interface CompanionWebSocketServerOptions<Context = unknown> {
  readonly path: string;
  readonly maxPayloadBytes?: number;
  readonly authenticate: (
    request: IncomingMessage,
  ) => Promise<Context | null> | Context | null;
  readonly onConnection?: (
    connection: CompanionWebSocketConnection<Context>,
    request: IncomingMessage,
  ) => void;
  readonly onMessage?: (
    connection: CompanionWebSocketConnection<Context>,
    message: string,
  ) => void;
  readonly onClose?: (
    connection: CompanionWebSocketConnection<Context>,
    code?: number,
  ) => void;
}

/**
 * Minimal, zero-dependency RFC 6455 WebSocket server attached to Node's HTTP
 * `upgrade` event for loopback companion streaming behind Tailscale Serve.
 */
export class CompanionWebSocketServer<Context = unknown> {
  readonly #connections = new Set<CompanionWebSocketClient<Context>>();
  readonly #maxPayloadBytes: number;
  readonly #options: CompanionWebSocketServerOptions<Context>;
  #server?: HttpServer;

  public constructor(options: CompanionWebSocketServerOptions<Context>) {
    this.#options = options;
    this.#maxPayloadBytes =
      options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  }

  public get connectionCount(): number {
    return this.#connections.size;
  }

  public attach(server: HttpServer): () => void {
    this.#server = server;
    const onUpgrade = (
      request: IncomingMessage,
      socket: Duplex,
      head: Buffer,
    ) => {
      void this.#handleUpgrade(request, socket, head);
    };
    server.on("upgrade", onUpgrade);
    return () => {
      server.off("upgrade", onUpgrade);
      if (this.#server === server) {
        this.#server = undefined;
      }
    };
  }

  public broadcastJson(value: unknown): void {
    const serialized = JSON.stringify(value);
    for (const connection of [...this.#connections]) {
      connection.sendText(serialized);
    }
  }

  public closeAll(code = 1001, reason = "Server shutting down"): void {
    for (const connection of [...this.#connections]) {
      connection.close(code, reason);
    }
  }

  async #handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    try {
      const requestPath = new URL(request.url ?? "/", "http://127.0.0.1")
        .pathname;
      if (requestPath !== this.#options.path) {
        writeHttpError(socket, 404, "Not Found");
        return;
      }

      const keyHeader = request.headers["sec-websocket-key"];
      const upgradeHeader = request.headers["upgrade"];
      const versionHeader = request.headers["sec-websocket-version"];
      if (
        typeof keyHeader !== "string" ||
        keyHeader.trim().length === 0 ||
        typeof upgradeHeader !== "string" ||
        upgradeHeader.toLowerCase() !== "websocket" ||
        versionHeader !== "13"
      ) {
        writeHttpError(socket, 400, "Bad Request");
        return;
      }

      const context = await this.#options.authenticate(request);
      if (context === null || context === undefined) {
        writeHttpError(socket, 401, "Unauthorized");
        return;
      }
      if (socket.destroyed) return;

      const accept = createHash("sha1")
        .update(keyHeader.trim() + WS_GUID, "ascii")
        .digest("base64");

      const responseHeaders = [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n");
      socket.write(responseHeaders);

      const client = new CompanionWebSocketClient(
        socket,
        context,
        this.#maxPayloadBytes,
        (message) => this.#options.onMessage?.(client, message),
        (code) => {
          this.#connections.delete(client);
          this.#options.onClose?.(client, code);
        },
      );
      this.#connections.add(client);
      this.#options.onConnection?.(client, request);
      if (head.length > 0) {
        client.ingest(head);
      }
    } catch {
      writeHttpError(socket, 500, "Internal Server Error");
    }
  }
}

class CompanionWebSocketClient<
  Context,
> implements CompanionWebSocketConnection<Context> {
  public readonly context: Context;
  readonly #maxPayloadBytes: number;
  readonly #onClose: (code?: number) => void;
  readonly #onMessage: (message: string) => void;
  readonly #socket: Duplex;
  #buffer: Buffer = Buffer.alloc(0);
  #closed = false;
  #fragmentChunks: Buffer[] = [];
  #fragmentOpcode: number | null = null;
  #fragmentTotalBytes = 0;

  public constructor(
    socket: Duplex,
    context: Context,
    maxPayloadBytes: number,
    onMessage: (message: string) => void,
    onClose: (code?: number) => void,
  ) {
    this.#socket = socket;
    this.context = context;
    this.#maxPayloadBytes = maxPayloadBytes;
    this.#onMessage = onMessage;
    this.#onClose = onClose;

    socket.on("data", (chunk: Buffer) => this.ingest(chunk));
    socket.on("close", () => this.#markClosed());
    socket.on("error", () => this.#markClosed());
  }

  public get isOpen(): boolean {
    return !this.#closed && !this.#socket.destroyed;
  }

  public sendText(text: string): void {
    if (!this.isOpen) return;
    this.#writeFrame(0x1, Buffer.from(text, "utf8"));
  }

  public sendJson(value: unknown): void {
    this.sendText(JSON.stringify(value));
  }

  public ping(): void {
    if (!this.isOpen) return;
    this.#writeFrame(0x9, Buffer.alloc(0));
  }

  public close(code = 1000, reason = ""): void {
    if (this.#closed) return;
    const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    if (!this.#socket.destroyed) {
      this.#writeFrame(0x8, payload);
      this.#socket.end();
    }
    this.#markClosed(code);
  }

  public ingest(chunk: Buffer): void {
    if (this.#closed) return;
    this.#buffer =
      this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

    while (this.#buffer.length >= 2 && !this.#closed) {
      const first = this.#buffer[0]!;
      const second = this.#buffer[1]!;
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;

      if (rsv !== 0 || !masked) {
        this.close(1002, "Protocol error");
        return;
      }

      let offset = 2;
      let payloadLength = second & 0x7f;
      if (payloadLength === 126) {
        if (this.#buffer.length < 4) return;
        payloadLength = this.#buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (this.#buffer.length < 10) return;
        const lengthBig = this.#buffer.readBigUInt64BE(2);
        if (lengthBig > BigInt(this.#maxPayloadBytes)) {
          this.close(1009, "Message too big");
          return;
        }
        payloadLength = Number(lengthBig);
        offset = 10;
      }

      if (payloadLength > this.#maxPayloadBytes) {
        this.close(1009, "Message too big");
        return;
      }

      const frameSize = offset + 4 + payloadLength;
      if (this.#buffer.length < frameSize) return;

      const mask = this.#buffer.subarray(offset, offset + 4);
      const maskedPayload = this.#buffer.subarray(offset + 4, frameSize);
      this.#buffer = this.#buffer.subarray(frameSize);

      const payload = Buffer.allocUnsafe(payloadLength);
      for (let i = 0; i < payloadLength; i += 1) {
        payload[i] = maskedPayload[i]! ^ mask[i & 3]!;
      }

      this.#handleFrame(fin, opcode, payload);
    }
  }

  #handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        this.close(1002, "Invalid control frame");
        return;
      }
      if (opcode === 0x8) {
        const closeCode =
          payload.length >= 2 ? payload.readUInt16BE(0) : undefined;
        this.close(closeCode ?? 1000);
        return;
      }
      if (opcode === 0x9) {
        this.#writeFrame(0xa, payload);
        return;
      }
      // 0xA pong: no-op
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (this.#fragmentOpcode !== null) {
        this.close(1002, "Unexpected data frame during fragmentation");
        return;
      }
      if (fin) {
        if (opcode === 0x1) {
          this.#onMessage(payload.toString("utf8"));
        }
        return;
      }
      this.#fragmentOpcode = opcode;
      this.#fragmentChunks = [payload];
      this.#fragmentTotalBytes = payload.length;
      return;
    }

    if (opcode === 0x0) {
      if (this.#fragmentOpcode === null) {
        this.close(1002, "Unexpected continuation frame");
        return;
      }
      this.#fragmentTotalBytes += payload.length;
      if (this.#fragmentTotalBytes > this.#maxPayloadBytes) {
        this.close(1009, "Message too big");
        return;
      }
      this.#fragmentChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this.#fragmentChunks);
        const origOpcode = this.#fragmentOpcode;
        this.#fragmentOpcode = null;
        this.#fragmentChunks = [];
        this.#fragmentTotalBytes = 0;
        if (origOpcode === 0x1) {
          this.#onMessage(full.toString("utf8"));
        }
      }
      return;
    }

    this.close(1002, "Unsupported opcode");
  }

  #writeFrame(opcode: number, payload: Buffer): void {
    if (this.#socket.destroyed) return;
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = length;
    } else if (length < 65_536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    this.#socket.write(Buffer.concat([header, payload]));
  }

  #markClosed(code?: number): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClose(code);
  }
}

function writeHttpError(socket: Duplex, status: number, message: string): void {
  if (!socket.destroyed) {
    socket.end(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
}
