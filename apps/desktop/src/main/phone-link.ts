import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex } from "node:stream";

import type * as LinkModule from "@teyrin/companion-protocol/link" with {
  "resolution-mode": "import",
};

import type { PhoneLinkIdentityV1 } from "./phone-link-identity.js";

/**
 * This computer's end of the hosted phone link.
 *
 * It keeps one connection open to the link. Each phone connection arrives over
 * it as an ordinary stream, which goes to the same phone server as any other.
 * That server speaks TLS on it, so the link only ever carries bytes it can't
 * read.
 */
export const PHONE_LINK_FILE = join("dist", "main", "phone-link.json");

const HANDSHAKE_TIMEOUT_MS = 20_000;
const KEEP_ALIVE_MS = 45_000;
const FIRST_RETRY_MS = 1_000;
const LONGEST_RETRY_MS = 60_000;
const MAX_STREAMS = 32;
/** The link's own close code for "another computer has this address". */
const REPLACED = 4000;

/** Where phones connect. Fixed when the app is built, never by a setting. */
export function readPhoneLinkUrl(appPath: string): string | undefined {
  try {
    const value = JSON.parse(
      readFileSync(join(appPath, PHONE_LINK_FILE), "utf8"),
    ) as Record<string, unknown>;
    const { relayUrl, schemaVersion } = value;
    if (schemaVersion !== 1 || typeof relayUrl !== "string") return undefined;
    const url = new URL(relayUrl);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export type PhoneLinkStateV1 = "connecting" | "offline" | "online" | "stopped";

export interface PhoneLinkOptionsV1 {
  readonly identity: PhoneLinkIdentityV1;
  /** https:// in a real build. Tests use http:// on this computer. */
  readonly relayUrl: string;
  readonly retryMs?: number;
}

export class PhoneLinkV1 {
  readonly #link: typeof LinkModule;
  readonly #options: PhoneLinkOptionsV1;
  readonly #streams = new Map<number, LinkStream>();
  readonly #waiting = new Set<() => void>();
  #handshake: NodeJS.Timeout | undefined;
  #heard = true;
  #keepAlive: NodeJS.Timeout | undefined;
  #onConnection: (stream: Duplex) => void = (stream) => stream.destroy();
  #retry: NodeJS.Timeout | undefined;
  #retryMs: number;
  #socket: WebSocket | undefined;
  #state: PhoneLinkStateV1 = "stopped";

  private constructor(options: PhoneLinkOptionsV1, link: typeof LinkModule) {
    this.#link = link;
    this.#options = options;
    this.#retryMs = options.retryMs ?? FIRST_RETRY_MS;
  }

  public static async create(
    options: PhoneLinkOptionsV1,
  ): Promise<PhoneLinkV1> {
    return new PhoneLinkV1(
      options,
      await import("@teyrin/companion-protocol/link"),
    );
  }

  public get state(): PhoneLinkStateV1 {
    return this.#state;
  }

  /** The address and certificate a phone is given when it pairs. */
  public get address(): {
    readonly fingerprint: string;
    readonly serverUrl: string;
  } {
    const { identity, relayUrl } = this.#options;
    return {
      fingerprint: identity.fingerprint,
      serverUrl: this.#link.linkServerUrl(relayUrl, identity.linkId),
    };
  }

  public start(onConnection: (stream: Duplex) => void): void {
    this.#onConnection = onConnection;
    if (this.#state === "stopped") this.#connect();
  }

  public stop(): void {
    this.#setState("stopped");
    this.#hangUp();
  }

  /** After sleep or a network change the old connection is often dead. */
  public reconnect(): void {
    if (this.#state === "stopped") return;
    this.#retryMs = this.#options.retryMs ?? FIRST_RETRY_MS;
    this.#connect();
  }

  public async waitUntilOnline(timeoutMs: number): Promise<boolean> {
    if (this.#state !== "online") {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#waiting.delete(check);
          resolve();
        };
        const check = () => {
          if (this.#state === "online" || this.#state === "stopped") done();
        };
        const timer = setTimeout(done, timeoutMs);
        this.#waiting.add(check);
      });
    }
    return this.state === "online";
  }

  #setState(state: PhoneLinkStateV1): void {
    this.#state = state;
    for (const check of [...this.#waiting]) check();
  }

  #connect(): void {
    this.#hangUp();
    this.#setState("connecting");
    const { identity, relayUrl } = this.#options;
    const base = relayUrl.replace(/^http/u, "ws");
    const socket = new WebSocket(`${base}/v1/computer/${identity.linkId}`);
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    // Events from a socket that has been given up on are ignored.
    const live = () => this.#socket === socket;
    socket.addEventListener("message", (event) => {
      if (live()) this.#receive(event.data as string | ArrayBuffer);
    });
    socket.addEventListener("close", (event) => {
      if (live()) this.#lost(event.code);
    });
    socket.addEventListener("error", () => {
      if (live()) this.#lost();
    });
    this.#handshake = setTimeout(() => {
      if (live()) this.#lost();
    }, HANDSHAKE_TIMEOUT_MS);
  }

  #hangUp(): void {
    clearTimeout(this.#handshake);
    clearTimeout(this.#retry);
    clearInterval(this.#keepAlive);
    const socket = this.#socket;
    this.#socket = undefined;
    for (const stream of [...this.#streams.values()]) stream.linkClosed();
    this.#streams.clear();
    try {
      socket?.close(1000);
    } catch {
      // Never opened.
    }
  }

  #lost(code?: number): void {
    this.#hangUp();
    this.#setState("offline");
    // Two copies of the same profile would otherwise take turns for ever.
    const base = code === REPLACED ? LONGEST_RETRY_MS : this.#retryMs;
    this.#retryMs = Math.min(this.#retryMs * 2, LONGEST_RETRY_MS);
    // Spread out, so a link that restarts isn't met by everyone at once.
    const wait = base * (0.75 + Math.random() / 2);
    this.#retry = setTimeout(() => this.#connect(), wait);
  }

  #receive(data: string | ArrayBuffer): void {
    this.#heard = true;
    if (typeof data === "string") {
      if (data !== "pong") this.#receiveText(data);
      return;
    }
    const frame = this.#link.decodeComputerFrame(new Uint8Array(data));
    if (!frame || this.#state !== "online") {
      this.#lost();
      return;
    }
    const stream = this.#streams.get(frame.stream);
    switch (frame.type) {
      case this.#link.LINK_FRAME_OPEN:
        this.#open(frame.stream);
        return;
      // A stream may have finished here while these were on their way.
      case this.#link.LINK_FRAME_DATA:
        stream?.linkData(frame.payload);
        return;
      case this.#link.LINK_FRAME_CREDIT:
        stream?.linkCredit(this.#link.decodeCredit(frame.payload));
        return;
      default:
        this.#streams.delete(frame.stream);
        stream?.linkClosed();
    }
  }

  #receiveText(data: string): void {
    let message: Record<string, unknown> | null;
    try {
      message = JSON.parse(data) as Record<string, unknown> | null;
    } catch {
      return;
    }
    if (this.#state !== "connecting") return;
    if (
      message?.["type"] === "challenge" &&
      typeof message["nonce"] === "string" &&
      message["nonce"].length <= 128
    ) {
      const { identity, relayUrl } = this.#options;
      this.#socket?.send(
        JSON.stringify({
          publicKey: identity.linkPublicKey,
          signature: identity.prove(new URL(relayUrl).host, message["nonce"]),
          type: "prove",
        }),
      );
    } else if (message?.["type"] === "ready") {
      clearTimeout(this.#handshake);
      this.#retryMs = this.#options.retryMs ?? FIRST_RETRY_MS;
      this.#keepAlive = setInterval(() => this.#checkAlive(), KEEP_ALIVE_MS);
      this.#setState("online");
    }
  }

  #checkAlive(): void {
    if (!this.#heard || this.#socket?.readyState !== WebSocket.OPEN) {
      this.#lost();
      return;
    }
    this.#heard = false;
    this.#socket.send("ping");
  }

  #open(id: number): void {
    const send = (type: number, payload?: Uint8Array) => {
      if (this.#socket?.readyState === WebSocket.OPEN) {
        this.#socket.send(this.#link.encodeComputerFrame(type, id, payload));
      }
    };
    if (this.#streams.has(id) || this.#streams.size >= MAX_STREAMS) {
      send(this.#link.LINK_FRAME_CLOSE);
      return;
    }
    const stream = new LinkStream(this.#link, send);
    this.#streams.set(id, stream);
    stream.once("close", () => {
      if (this.#streams.get(id) === stream) this.#streams.delete(id);
    });
    this.#onConnection(stream);
  }
}

/**
 * One connection over the link, as a Node stream. Either side may only have so
 * much on the way, so a slow phone slows the sender instead of filling memory.
 */
export class LinkStream extends Duplex {
  readonly #link: typeof LinkModule;
  readonly #send: (type: number, payload?: Uint8Array) => void;
  #closed = false;
  /** How much this end may still send. */
  #credit: number;
  #outgoing: { data: Buffer; done: () => void } | undefined;
  /** How much the other end may still send. */
  #window: number;

  public constructor(
    link: typeof LinkModule,
    send: (type: number, payload?: Uint8Array) => void,
  ) {
    super({ allowHalfOpen: true });
    this.#link = link;
    this.#send = send;
    this.#credit = link.LINK_WINDOW_BYTES;
    this.#window = link.LINK_WINDOW_BYTES;
    // A dropped phone is normal. Whoever uses the stream sees it close.
    this.on("error", () => undefined);
    // Once everything has been read there is nobody left to talk to. Closing,
    // rather than ending, lets TLS try to say goodbye without that being an
    // error, and frees the connection even if whoever used it does nothing.
    this.once("end", () => setImmediate(() => this.destroy()));
  }

  public linkData(payload: Uint8Array): void {
    if (this.destroyed || this.readableEnded) return;
    this.#window -= payload.length;
    if (this.#window < 0) {
      this.destroy(new Error("The phone sent more than it was allowed."));
      return;
    }
    this.push(Buffer.from(payload));
    this.#allowMore();
  }

  public linkCredit(bytes: number): void {
    this.#credit += bytes;
    if (this.#credit > this.#link.LINK_WINDOW_BYTES) {
      this.destroy(new Error("The phone gave more credit than it had."));
      return;
    }
    this.#pump();
  }

  public linkClosed(): void {
    this.#closed = true;
    if (this.destroyed) return;
    // Let what has already arrived be read, then finish.
    if (this.#outgoing) this.destroy();
    else this.push(null);
  }

  public override _read(): void {
    this.#allowMore();
  }

  public override _write(
    data: Buffer,
    _encoding: BufferEncoding,
    done: () => void,
  ): void {
    if (this.#closed) {
      // Nobody is there to receive it. The reader learns that from the end.
      done();
      return;
    }
    this.#outgoing = { data, done };
    this.#pump();
  }

  public override _writev(
    chunks: { chunk: Buffer; encoding: BufferEncoding }[],
    done: () => void,
  ): void {
    this._write(
      Buffer.concat(chunks.map(({ chunk }) => chunk)),
      "binary",
      done,
    );
  }

  public override _final(done: () => void): void {
    this.#sayClosed();
    if (!this.readableEnded) this.push(null);
    done();
  }

  public override _destroy(
    error: Error | null,
    done: (error: Error | null) => void,
  ): void {
    this.#sayClosed();
    this.#outgoing = undefined;
    done(error);
  }

  #sayClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#send(this.#link.LINK_FRAME_CLOSE);
  }

  #pump(): void {
    const outgoing = this.#outgoing;
    if (!outgoing) return;
    while (outgoing.data.length > 0 && this.#credit > 0) {
      const size = Math.min(
        outgoing.data.length,
        this.#credit,
        this.#link.LINK_MAX_CHUNK_BYTES,
      );
      this.#credit -= size;
      this.#send(this.#link.LINK_FRAME_DATA, outgoing.data.subarray(0, size));
      outgoing.data = outgoing.data.subarray(size);
    }
    if (outgoing.data.length === 0) {
      this.#outgoing = undefined;
      outgoing.done();
    }
  }

  /** Tells the other end once enough of what it sent has been read. */
  #allowMore(): void {
    if (this.#closed) return;
    const read =
      this.#link.LINK_WINDOW_BYTES - this.#window - this.readableLength;
    if (read < this.#link.LINK_CREDIT_STEP_BYTES) return;
    this.#window += read;
    this.#send(this.#link.LINK_FRAME_CREDIT, this.#link.encodeCredit(read));
  }
}
