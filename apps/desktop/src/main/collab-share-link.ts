import { createECDH, createPrivateKey } from "node:crypto";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import type { Duplex } from "node:stream";

import type * as ShareLinkModule from "@teyrin/collab-protocol/share-link" with {
  "resolution-mode": "import",
};

import type { CollabHostService, ShareLinkStateV1 } from "./collab-host.js";
import type { PhoneLinkIdentityV1 } from "./phone-link-identity.js";
import { PhoneLinkV1 } from "./phone-link.js";

/**
 * Lets people with an invite reach a shared project from their own browser.
 *
 * It uses the same hosted link as the phone apps, on an address and key of its
 * own, and is connected only while something is shared. A guest's requests go
 * to the sharing server on this computer, which decides what each may do;
 * nothing here grants anything.
 */
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** A guest with nothing open is let go. Their page reconnects by itself. */
const IDLE_MS = 120_000;
const MAX_REQUESTS = 8;
const MAX_REQUEST_BYTES = 1024 * 1024;
/** Wrong invites or sessions on one connection before it is closed. */
const MAX_REFUSALS = 10;

/** The only things a guest may ask for. Project tools are not among them. */
const ALLOWED = [
  ["POST", /^\/api\/collab\/join$/u],
  ["POST", /^\/api\/collab\/rooms\/[^/?#]{1,200}\/events$/u],
  [
    "GET",
    /^\/api\/collab\/rooms\/[^/?#]{1,200}\/(?:events|sync|items|items\/(?:chats|files)\/[\w-]{1,160})(?:\?sinceSeq=\d{1,15})?$/u,
  ],
] as const;
const REQUEST_HEADERS = ["authorization", "content-type"] as const;
const RESPONSE_HEADERS = [
  "content-disposition",
  "content-length",
  "content-type",
] as const;

type ShareLink = typeof ShareLinkModule;
type ShareKey = ShareLinkModule.ShareKeyV1;

/** This computer's key, as the share page's handshake uses it. */
export function shareKeyFromIdentity(identity: PhoneLinkIdentityV1): ShareKey {
  const { d } = createPrivateKey(identity.tlsPrivateKeyPem).export({
    format: "jwk",
  });
  if (!d) throw new Error("This computer's sharing key can't be used.");
  const key = createECDH("prime256v1");
  key.setPrivateKey(Buffer.from(d, "base64url"));
  return {
    // Refuses anything that isn't a point on the curve.
    agree: (other) => key.computeSecret(other),
    publicKey: key.getPublicKey(),
  };
}

export interface CollabShareLinkOptionsV1 {
  readonly host: Pick<
    CollabHostService,
    | "getServerAddress"
    | "isSharing"
    | "shareLinkChanged"
    | "startServer"
    | "stopServer"
  >;
  readonly loadIdentity: () => Promise<PhoneLinkIdentityV1>;
  /** Missing in a build that wasn't given one. Sharing then says so. */
  readonly relayUrl?: string | undefined;
  readonly retryMs?: number;
}

export class CollabShareLinkV1 {
  readonly #options: CollabShareLinkOptionsV1;
  #closed = false;
  #identity: Promise<PhoneLinkIdentityV1> | undefined;
  #link: PhoneLinkV1 | undefined;
  #turn: Promise<void> = Promise.resolve();
  #watch: NodeJS.Timeout | undefined;
  #lastState: ShareLinkStateV1 = "off";

  public constructor(options: CollabShareLinkOptionsV1) {
    this.#options = options;
  }

  public get state(): ShareLinkStateV1 {
    if (!this.#options.relayUrl) return "unavailable";
    const state = this.#link?.state ?? "stopped";
    return state === "stopped" ? "off" : state;
  }

  /** What an invite has to say for a guest to find this computer. */
  public async address(): Promise<{
    readonly fingerprint: string;
    readonly linkId: string;
    readonly pageUrl: string;
  }> {
    if (!this.#options.relayUrl) {
      throw new Error("This copy of Teyrin was built without sharing links.");
    }
    const [identity, share] = await Promise.all([
      this.#loadIdentity(),
      import("@teyrin/collab-protocol/share-link"),
    ]);
    return {
      fingerprint: await share.shareKeyFingerprint(
        shareKeyFromIdentity(identity).publicKey,
      ),
      linkId: identity.linkId,
      pageUrl: share.SHARE_PAGE_URL,
    };
  }

  /** Connects if anything is shared, and disconnects if nothing is. */
  public sync(): Promise<void> {
    this.#turn = this.#turn
      .then(() => this.#sync())
      .catch((error: unknown) => {
        console.warn("[sharing] Couldn't change the connection:", error);
      });
    return this.#turn;
  }

  public reconnect(): void {
    this.#link?.reconnect();
  }

  public close(): void {
    this.#closed = true;
    this.#disconnect();
  }

  async #sync(): Promise<void> {
    const { host, relayUrl, retryMs } = this.#options;
    if (this.#closed || !host.isSharing()) {
      this.#disconnect();
      if (!this.#closed) await host.stopServer();
      return;
    }
    await host.startServer();
    if (this.#link || !relayUrl) return;
    const [identity, share] = await Promise.all([
      this.#loadIdentity(),
      import("@teyrin/collab-protocol/share-link"),
    ]);
    const link = await PhoneLinkV1.create({
      identity,
      relayUrl,
      ...(retryMs === undefined ? {} : { retryMs }),
    });
    if (this.#closed) return;
    const key = shareKeyFromIdentity(identity);
    this.#link = link;
    link.start((stream) => {
      void serveShareGuest(stream, {
        address: () => host.getServerAddress()?.url,
        key,
        linkId: identity.linkId,
        share,
      });
    });
    this.#watch = setInterval(() => {
      this.#reportState();
      // The last invite may have run out.
      if (!host.isSharing()) void this.sync();
    }, 1_000);
    this.#watch.unref();
    this.#reportState();
  }

  #loadIdentity(): Promise<PhoneLinkIdentityV1> {
    this.#identity ??= this.#options.loadIdentity().catch((error: unknown) => {
      this.#identity = undefined;
      throw error;
    });
    return this.#identity;
  }

  #disconnect(): void {
    clearInterval(this.#watch);
    this.#link?.stop();
    this.#link = undefined;
    if (!this.#closed) this.#reportState();
  }

  #reportState(): void {
    const { state } = this;
    if (state === this.#lastState) return;
    this.#lastState = state;
    this.#options.host.shareLinkChanged();
  }
}

export interface ServeShareGuestOptionsV1 {
  /** The sharing server on this computer, or nothing while it is stopped. */
  readonly address: () => string | undefined;
  readonly key: ShareKey;
  readonly linkId: string;
  readonly share: ShareLink;
}

/** Answers one guest until either side leaves. Never rejects. */
export async function serveShareGuest(
  stream: Duplex,
  options: ServeShareGuestOptionsV1,
): Promise<void> {
  const guest = new ShareGuest(stream, options);
  try {
    await guest.run();
  } catch {
    // Broken, tampered with or simply gone. Either way it is over.
  } finally {
    guest.end();
  }
}

interface GuestRequest {
  bytes: number;
  outgoing: ClientRequest;
  response?: IncomingMessage;
}

class ShareGuest {
  readonly #options: ServeShareGuestOptionsV1;
  readonly #requests = new Map<number, GuestRequest>();
  readonly #stream: Duplex;
  #channel: ShareLinkModule.ShareChannel | undefined;
  #refusals = 0;
  #timer: NodeJS.Timeout | undefined;

  public constructor(stream: Duplex, options: ServeShareGuestOptionsV1) {
    this.#stream = stream;
    this.#options = options;
  }

  public async run(): Promise<void> {
    const { key, linkId, share } = this.#options;
    let early: Buffer = Buffer.alloc(0);
    this.#endAfter(HANDSHAKE_TIMEOUT_MS);
    for await (const chunk of this.#stream) {
      let bytes = chunk as Buffer;
      if (!this.#channel) {
        early = Buffer.concat([early, bytes]);
        if (early.length < share.SHARE_HELLO_BYTES) continue;
        const { channel, reply } = await share.answerShareHandshake({
          hello: early.subarray(0, share.SHARE_HELLO_BYTES),
          key,
          linkId,
          write: (sealed) => this.#write(sealed),
        });
        await this.#write(reply);
        this.#channel = channel;
        this.#endAfter(IDLE_MS);
        bytes = early.subarray(share.SHARE_HELLO_BYTES);
      }
      for (const message of await this.#channel.receive(bytes)) {
        this.#handle(message);
      }
    }
  }

  public end(): void {
    clearTimeout(this.#timer);
    for (const request of this.#requests.values()) {
      request.outgoing.destroy();
      request.response?.destroy();
    }
    this.#requests.clear();
    this.#stream.destroy();
  }

  #endAfter(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.end(), ms);
    this.#timer.unref();
  }

  #write(bytes: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#stream.destroyed) {
        reject(new Error("The guest has left."));
        return;
      }
      this.#stream.write(bytes, (error) => (error ? reject(error) : resolve()));
    });
  }

  #handle(message: ShareLinkModule.ShareMessageV1): void {
    const { share } = this.#options;
    const request = this.#requests.get(message.request);
    switch (message.type) {
      case share.SHARE_HEAD:
        if (request) throw new Error("That request number is in use.");
        this.#open(message.request, message.payload);
        return;
      case share.SHARE_DATA:
        // It may have finished here while this was on its way.
        if (!request) return;
        request.bytes += message.payload.length;
        if (request.bytes > MAX_REQUEST_BYTES) {
          throw new Error("That request is too long.");
        }
        request.outgoing.write(message.payload);
        return;
      case share.SHARE_END:
        request?.outgoing.end();
        return;
      case share.SHARE_CANCEL:
        request?.outgoing.destroy();
        request?.response?.destroy();
        this.#finished(message.request);
        return;
      default:
        throw new Error("Unexpected message.");
    }
  }

  #open(id: number, payload: Uint8Array): void {
    const head = JSON.parse(Buffer.from(payload).toString("utf8")) as {
      readonly headers?: Record<string, unknown>;
      readonly method?: unknown;
      readonly path?: unknown;
    } | null;
    const method = String(head?.method);
    const path = String(head?.path);
    const address = this.#options.address();
    if (!ALLOWED.some(([verb, route]) => verb === method && route.test(path))) {
      this.#refuse(id, 404, "not_found");
      return;
    }
    if (!address) {
      this.#refuse(id, 503, "host_paused");
      return;
    }
    if (this.#requests.size >= MAX_REQUESTS) {
      this.#refuse(id, 429, "too_many_requests");
      return;
    }
    const headers: Record<string, string> = {};
    for (const name of REQUEST_HEADERS) {
      const value = head?.headers?.[name];
      if (typeof value === "string" && value.length <= 1_024) {
        headers[name] = value;
      }
    }
    const outgoing = httpRequest(`${address}${path}`, { headers, method });
    const request: GuestRequest = { bytes: 0, outgoing };
    this.#requests.set(id, request);
    clearTimeout(this.#timer);
    outgoing.on("response", (response) => {
      request.response = response;
      void this.#answer(id, response);
    });
    outgoing.on("error", () => {
      if (request.response || !this.#requests.has(id)) return;
      this.#finished(id);
      this.#say(this.#options.share.SHARE_CANCEL, id);
    });
  }

  async #answer(id: number, response: IncomingMessage): Promise<void> {
    const { share } = this.#options;
    const status = response.statusCode ?? 500;
    if (status === 401) this.#refusals += 1;
    try {
      const headers: Record<string, string> = {};
      for (const name of RESPONSE_HEADERS) {
        const value = response.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      await this.#channel?.send(
        share.SHARE_HEAD,
        id,
        Buffer.from(JSON.stringify({ headers, status })),
      );
      for await (const chunk of response) {
        await this.#channel?.sendData(id, chunk as Buffer);
      }
      await this.#channel?.send(share.SHARE_END, id);
    } catch {
      this.#say(share.SHARE_CANCEL, id);
    }
    this.#finished(id);
    if (this.#refusals >= MAX_REFUSALS) this.end();
  }

  #refuse(id: number, status: number, code: string): void {
    const { share } = this.#options;
    this.#say(
      share.SHARE_HEAD,
      id,
      Buffer.from(
        JSON.stringify({
          headers: { "content-type": "application/json; charset=utf-8" },
          status,
        }),
      ),
    );
    this.#say(
      share.SHARE_DATA,
      id,
      Buffer.from(JSON.stringify({ error: { code } })),
    );
    this.#say(share.SHARE_END, id);
  }

  /** For when there is nobody waiting to hear that it didn't arrive. */
  #say(type: number, id: number, payload?: Uint8Array): void {
    this.#channel?.send(type, id, payload).catch(() => undefined);
  }

  #finished(id: number): void {
    this.#requests.delete(id);
    if (this.#requests.size === 0 && !this.#stream.destroyed) {
      this.#endAfter(IDLE_MS);
    }
  }
}
