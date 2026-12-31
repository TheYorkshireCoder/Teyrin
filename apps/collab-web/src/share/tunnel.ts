import {
  SHARE_CANCEL,
  SHARE_DATA,
  SHARE_END,
  SHARE_HEAD,
  SHARE_REPLY_BYTES,
  ShareLinkError,
  startShareHandshake,
  type ShareChannel,
  type ShareMessageV1,
} from "@teyrin/collab-protocol/share-link";
import {
  decodeCredit,
  decodePhoneFrame,
  encodeCredit,
  encodePhoneFrame,
  LINK_CREDIT_STEP_BYTES,
  LINK_FRAME_CREDIT,
  LINK_FRAME_DATA,
  LINK_MAX_CHUNK_BYTES,
  LINK_WINDOW_BYTES,
} from "@teyrin/companion-protocol/link";

/** Why a guest can't get through, in terms the page can explain. */
export type TunnelProblem = "busy" | "identity" | "network" | "offline";

export class TunnelError extends Error {
  public constructor(public readonly problem: TunnelProblem) {
    super(problem);
    this.name = "TunnelError";
  }
}

/** The link's own close codes: see services/phone-link/src/room.ts. */
const CLOSED: Readonly<Record<number, TunnelProblem>> = {
  4002: "offline",
  4003: "offline",
  4008: "busy",
  4009: "busy",
};
const CONNECT_TIMEOUT_MS = 20_000;
/** The computer says something at least this often while a request is open. */
const SILENCE_MS = 60_000;

export interface TunnelOptions {
  readonly fingerprint: string;
  /** Such as wss://link.teyrin.app */
  readonly link: string;
  readonly linkId: string;
}

/**
 * Requests to the computer that is sharing, over one private connection. It
 * connects when first used, and again after it drops.
 */
export class ShareTunnel {
  readonly #options: TunnelOptions;
  #connection: Promise<Connection> | undefined;

  public constructor(options: TunnelOptions) {
    this.#options = options;
  }

  /** Works like the browser's own, for a path on the sharing computer. */
  public readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input,
      "https://computer.invalid",
    );
    const connection = await this.#connect();
    return connection.request(`${url.pathname}${url.search}`, init ?? {});
  };

  public close(): void {
    void this.#connection?.then(
      (connection) => connection.close("network"),
      () => undefined,
    );
    this.#connection = undefined;
  }

  #connect(): Promise<Connection> {
    if (this.#connection) return this.#connection;
    const connection = Connection.open(this.#options, () => {
      if (this.#connection === connection) this.#connection = undefined;
    });
    this.#connection = connection;
    connection.catch(() => {
      if (this.#connection === connection) this.#connection = undefined;
    });
    return connection;
  }
}

interface Waiting {
  body?: ReadableStreamDefaultController<Uint8Array>;
  readonly reject: (error: Error) => void;
  readonly resolve: (response: Response) => void;
}

class Connection {
  readonly #onClosed: () => void;
  readonly #requests = new Map<number, Waiting>();
  readonly #socket: WebSocket;
  #channel: ShareChannel | undefined;
  #credit = LINK_WINDOW_BYTES;
  #heard = Date.now();
  #nextRequest = 1;
  #problem: TunnelProblem | undefined;
  #unacknowledged = 0;
  #waitingForCredit: (() => void)[] = [];
  readonly #watch: ReturnType<typeof setInterval>;

  private constructor(socket: WebSocket, onClosed: () => void) {
    this.#socket = socket;
    this.#onClosed = onClosed;
    this.#watch = setInterval(() => {
      if (this.#requests.size > 0 && Date.now() - this.#heard > SILENCE_MS) {
        this.close("network");
      }
    }, 5_000);
  }

  public static async open(
    { fingerprint, link, linkId }: TunnelOptions,
    onClosed: () => void,
  ): Promise<Connection> {
    const handshake = await startShareHandshake({ fingerprint, linkId });
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${link}/v1/guest/${linkId}`);
      socket.binaryType = "arraybuffer";
      const connection = new Connection(socket, onClosed);
      const fail = (problem: TunnelProblem) => {
        clearTimeout(timer);
        connection.close(problem);
        reject(new TunnelError(connection.#problem ?? problem));
      };
      const timer = setTimeout(() => fail("network"), CONNECT_TIMEOUT_MS);
      socket.addEventListener("open", () => {
        void connection.#write(handshake.hello);
      });
      socket.addEventListener("close", ({ code }) => {
        fail(CLOSED[code] ?? "network");
      });
      let early = new Uint8Array(0);
      const receive = async (bytes: Uint8Array) => {
        let rest = bytes;
        if (!connection.#channel) {
          early = joined(early, bytes);
          if (early.length < SHARE_REPLY_BYTES) return;
          connection.#channel = await handshake.finish(
            early.slice(0, SHARE_REPLY_BYTES),
            (sealed) => connection.#write(sealed),
          );
          clearTimeout(timer);
          resolve(connection);
          rest = early.slice(SHARE_REPLY_BYTES);
        }
        for (const message of await connection.#channel.receive(rest)) {
          connection.#answered(message);
        }
      };
      // One at a time: each waits for the browser's cryptography.
      let turn = Promise.resolve();
      socket.addEventListener("message", ({ data }) => {
        turn = turn
          .then(() => connection.#frame(data as ArrayBuffer, receive))
          .catch((error: unknown) => {
            fail(error instanceof ShareLinkError ? "identity" : "network");
          });
      });
    });
  }

  public close(problem: TunnelProblem): void {
    if (this.#problem) return;
    this.#problem = problem;
    clearInterval(this.#watch);
    this.#onClosed();
    for (const wake of this.#waitingForCredit) wake();
    const error = new TunnelError(problem);
    for (const { body, reject } of this.#requests.values()) {
      if (body) body.error(error);
      else reject(error);
    }
    this.#requests.clear();
    this.#socket.close(1000);
  }

  public async request(path: string, init: RequestInit): Promise<Response> {
    if (this.#problem) throw new TunnelError(this.#problem);
    const { signal } = init;
    signal?.throwIfAborted();
    const id = this.#nextRequest++;
    const channel = this.#channel!;
    const response = new Promise<Response>((resolve, reject) => {
      this.#requests.set(id, { reject, resolve });
    });
    const cancel = () => {
      const waiting = this.#requests.get(id);
      if (!waiting) return;
      this.#requests.delete(id);
      const error = new DOMException("Stopped", "AbortError");
      if (waiting.body) waiting.body.error(error);
      else waiting.reject(error);
      channel.send(SHARE_CANCEL, id).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const headers = Object.fromEntries(new Headers(init.headers));
    const send = async () => {
      await channel.send(
        SHARE_HEAD,
        id,
        encode(JSON.stringify({ headers, method: init.method ?? "GET", path })),
      );
      if (typeof init.body === "string") {
        await channel.sendData(id, encode(init.body));
      }
      await channel.send(SHARE_END, id);
    };
    send().catch(() => this.close("network"));
    return response;
  }

  #answered({ payload, request, type }: ShareMessageV1): void {
    const waiting = this.#requests.get(request);
    // Given up on here while it was still on its way.
    if (!waiting) return;
    switch (type) {
      case SHARE_HEAD: {
        const { headers, status } = JSON.parse(
          new TextDecoder().decode(payload),
        ) as {
          readonly headers: Record<string, string>;
          readonly status: number;
        };
        const body = new ReadableStream<Uint8Array>({
          cancel: () => {
            if (!this.#requests.delete(request)) return;
            this.#channel?.send(SHARE_CANCEL, request).catch(() => undefined);
          },
          start: (controller) => {
            waiting.body = controller;
          },
        });
        waiting.resolve(new Response(body, { headers, status }));
        return;
      }
      case SHARE_DATA:
        waiting.body?.enqueue(new Uint8Array(payload));
        return;
      case SHARE_END:
        this.#requests.delete(request);
        waiting.body?.close();
        return;
      case SHARE_CANCEL:
        this.#requests.delete(request);
        if (waiting.body) waiting.body.error(new TunnelError("network"));
        else waiting.reject(new TunnelError("network"));
        return;
      default:
        throw new ShareLinkError("Unexpected message.");
    }
  }

  async #frame(
    data: ArrayBuffer,
    receive: (bytes: Uint8Array) => Promise<void>,
  ): Promise<void> {
    if (this.#problem) return;
    this.#heard = Date.now();
    const frame = decodePhoneFrame(new Uint8Array(data));
    if (frame?.type === LINK_FRAME_CREDIT) {
      this.#credit += decodeCredit(frame.payload);
      for (const wake of this.#waitingForCredit.splice(0)) wake();
    } else if (frame?.type === LINK_FRAME_DATA) {
      await receive(frame.payload);
      this.#unacknowledged += frame.payload.length;
      if (this.#unacknowledged >= LINK_CREDIT_STEP_BYTES) {
        this.#socket.send(
          encodePhoneFrame(
            LINK_FRAME_CREDIT,
            encodeCredit(this.#unacknowledged),
          ),
        );
        this.#unacknowledged = 0;
      }
    } else {
      throw new TunnelError("network");
    }
  }

  async #write(bytes: Uint8Array): Promise<void> {
    for (let at = 0; at < bytes.length; at += LINK_MAX_CHUNK_BYTES) {
      const chunk = bytes.subarray(at, at + LINK_MAX_CHUNK_BYTES);
      while (this.#credit < chunk.length && !this.#problem) {
        await new Promise<void>((wake) => this.#waitingForCredit.push(wake));
      }
      if (this.#problem) throw new TunnelError(this.#problem);
      this.#credit -= chunk.length;
      this.#socket.send(encodePhoneFrame(LINK_FRAME_DATA, chunk));
    }
  }
}

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function joined(first: Uint8Array, second: Uint8Array) {
  const all = new Uint8Array(first.length + second.length);
  all.set(first);
  all.set(second, first.length);
  return all;
}
