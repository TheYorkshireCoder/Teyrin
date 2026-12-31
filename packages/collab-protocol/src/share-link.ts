/**
 * The private channel between a guest's browser and the computer that is
 * sharing a project.
 *
 * It runs over the same hosted link the phone apps use, which only passes bytes
 * along. Phones speak TLS inside that link, but a web page can't open a TLS
 * connection of its own, so this does the equivalent job with the browser's
 * built-in cryptography:
 *
 * - The invite names the computer's key by its fingerprint, in the part of a
 *   web address that is never sent to a server. A guest accepts no other key.
 * - Both sides also make a key for this one connection, so a connection
 *   recorded today can't be read later with a stolen computer key.
 * - Everything after that is AES-256-GCM, with a separate key and a counter for
 *   each direction, so nothing can be read, changed, repeated or reordered.
 *
 * The shape is the well-known Noise "NK" pattern on P-256. The guest is not
 * identified here: that is what the invite and the session it opens are for.
 *
 * No Node or browser imports: the same code runs in both places.
 */
export const SHARE_PROTOCOL_V1 = "teyrin-share-v1";

/** Where an invite opens. Only this page may connect as a guest. */
export const SHARE_PAGE_URL = "https://teyrin.app/share/";

/** Parts of a request or its answer. Each names the request it belongs to. */
export const SHARE_HEAD = 1;
export const SHARE_DATA = 2;
export const SHARE_END = 3;
/** Given up on by whichever side says it. */
export const SHARE_CANCEL = 4;

/** Most bytes one message may carry. */
export const SHARE_MAX_DATA_BYTES = 32 * 1024;

const VERSION = 1;
const PUBLIC_KEY_BYTES = 65;
export const SHARE_HELLO_BYTES = 1 + PUBLIC_KEY_BYTES;
export const SHARE_REPLY_BYTES = 1 + 2 * PUBLIC_KEY_BYTES;

const MESSAGE_HEADER_BYTES = 5;
const LENGTH_BYTES = 4;
const TAG_BYTES = 16;
const MAX_RECORD_BYTES =
  MESSAGE_HEADER_BYTES + SHARE_MAX_DATA_BYTES + TAG_BYTES;

type Bytes = Uint8Array<ArrayBuffer>;

export class ShareLinkError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ShareLinkError";
  }
}

export interface ShareMessageV1 {
  readonly payload: Uint8Array;
  readonly request: number;
  readonly type: number;
}

/** A P-256 key that can agree a secret with somebody else's public key. */
export interface ShareKeyV1 {
  /** Uncompressed point, 65 bytes. */
  readonly publicKey: Uint8Array;
  agree(otherPublicKey: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;

async function connectionKey(): Promise<ShareKeyV1> {
  const pair = await crypto.subtle.generateKey(CURVE, false, ["deriveBits"]);
  return {
    agree: async (other) => {
      const key = await crypto.subtle.importKey(
        "raw",
        copy(other),
        CURVE,
        false,
        [],
      );
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: "ECDH", public: key },
          pair.privateKey,
          256,
        ),
      );
    },
    publicKey: new Uint8Array(
      await crypto.subtle.exportKey("raw", pair.publicKey),
    ),
  };
}

/** What an invite calls a computer's key. */
export async function shareKeyFingerprint(
  publicKey: Uint8Array,
): Promise<string> {
  return base64Url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", copy(publicKey))),
  );
}

export interface GuestHandshakeV1 {
  /** The first thing the guest sends. */
  readonly hello: Uint8Array;
  /** Checks the computer's reply and opens the channel. */
  finish(
    reply: Uint8Array,
    write: (bytes: Uint8Array) => Promise<void> | void,
  ): Promise<ShareChannel>;
}

export async function startShareHandshake(input: {
  readonly fingerprint: string;
  readonly linkId: string;
}): Promise<GuestHandshakeV1> {
  const mine = await connectionKey();
  return {
    finish: async (reply, write) => {
      if (reply.length !== SHARE_REPLY_BYTES || reply[0] !== VERSION) {
        throw new ShareLinkError("This share needs a newer version.");
      }
      const computer = reply.subarray(1, 1 + PUBLIC_KEY_BYTES);
      const connection = reply.subarray(1 + PUBLIC_KEY_BYTES);
      if ((await shareKeyFingerprint(computer)) !== input.fingerprint) {
        throw new ShareLinkError("This is not the computer that invited you.");
      }
      const keys = await deriveKeys(
        input.linkId,
        [mine.publicKey, computer, connection],
        [await mine.agree(computer), await mine.agree(connection)],
      );
      return new ShareChannel(keys.guest, keys.computer, write);
    },
    hello: join([Uint8Array.of(VERSION), mine.publicKey]),
  };
}

/** The computer's half. Throws if the hello isn't one. */
export async function answerShareHandshake(input: {
  readonly hello: Uint8Array;
  readonly key: ShareKeyV1;
  readonly linkId: string;
  readonly write: (bytes: Uint8Array) => Promise<void> | void;
}): Promise<{ readonly channel: ShareChannel; readonly reply: Uint8Array }> {
  const { hello, key } = input;
  if (hello.length !== SHARE_HELLO_BYTES || hello[0] !== VERSION) {
    throw new ShareLinkError("This is not a guest's hello.");
  }
  const guest = hello.subarray(1);
  const connection = await connectionKey();
  const keys = await deriveKeys(
    input.linkId,
    [guest, key.publicKey, connection.publicKey],
    [await key.agree(guest), await connection.agree(guest)],
  );
  return {
    channel: new ShareChannel(keys.computer, keys.guest, input.write),
    reply: join([Uint8Array.of(VERSION), key.publicKey, connection.publicKey]),
  };
}

/** Every key said so far goes into the result, so none can be swapped. */
async function deriveKeys(
  linkId: string,
  publicKeys: readonly Uint8Array[],
  secrets: readonly Uint8Array[],
) {
  const said = await crypto.subtle.digest(
    "SHA-256",
    join([text(`${SHARE_PROTOCOL_V1}\n${linkId}\n`), ...publicKeys]),
  );
  const secret = await crypto.subtle.importKey(
    "raw",
    join(secrets),
    "HKDF",
    false,
    ["deriveKey"],
  );
  const direction = (from: string, use: "decrypt" | "encrypt") =>
    crypto.subtle.deriveKey(
      {
        hash: "SHA-256",
        info: text(`${SHARE_PROTOCOL_V1} from ${from}`),
        name: "HKDF",
        salt: said,
      },
      secret,
      { length: 256, name: "AES-GCM" },
      false,
      [use],
    );
  const both = async (from: string) => ({
    decrypt: await direction(from, "decrypt"),
    encrypt: await direction(from, "encrypt"),
  });
  return { computer: await both("computer"), guest: await both("guest") };
}

type DirectionKeys = Awaited<ReturnType<typeof deriveKeys>>["guest"];

/**
 * Messages in and out once both sides have agreed keys. After any error the
 * channel is finished: carrying on could hide that something was removed.
 */
export class ShareChannel {
  readonly #mine: DirectionKeys;
  readonly #theirs: DirectionKeys;
  readonly #write: (bytes: Uint8Array) => Promise<void> | void;
  #broken = false;
  #received = 0;
  #receiving: Promise<unknown> = Promise.resolve();
  #sending: Promise<unknown> = Promise.resolve();
  #sent = 0;
  #unread: Uint8Array = new Uint8Array(0);

  public constructor(
    mine: DirectionKeys,
    theirs: DirectionKeys,
    write: (bytes: Uint8Array) => Promise<void> | void,
  ) {
    this.#mine = mine;
    this.#theirs = theirs;
    this.#write = write;
  }

  /** Resolves once written, so a slow reader slows whoever is sending. */
  public send(
    type: number,
    request: number,
    payload: Uint8Array = new Uint8Array(0),
  ): Promise<void> {
    if (payload.length > SHARE_MAX_DATA_BYTES) {
      return Promise.reject(new ShareLinkError("That message is too long."));
    }
    const message = new Uint8Array(MESSAGE_HEADER_BYTES + payload.length);
    message[0] = type;
    new DataView(message.buffer).setUint32(1, request);
    message.set(payload, MESSAGE_HEADER_BYTES);
    return this.#inTurn("send", async () => {
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { iv: counter(this.#sent++), name: "AES-GCM" },
          this.#mine.encrypt,
          message,
        ),
      );
      const length = new Uint8Array(LENGTH_BYTES);
      new DataView(length.buffer).setUint32(0, sealed.length);
      await this.#write(join([length, sealed]));
    });
  }

  /** Splits something longer into as many messages as it takes. */
  public async sendData(request: number, data: Uint8Array): Promise<void> {
    for (let at = 0; at < data.length; at += SHARE_MAX_DATA_BYTES) {
      await this.send(
        SHARE_DATA,
        request,
        data.subarray(at, at + SHARE_MAX_DATA_BYTES),
      );
    }
  }

  /** The whole messages now complete, in order. */
  public receive(bytes: Uint8Array): Promise<readonly ShareMessageV1[]> {
    return this.#inTurn("receive", async () => {
      this.#unread = join([this.#unread, bytes]);
      const messages: ShareMessageV1[] = [];
      let at = 0;
      while (this.#unread.length - at >= LENGTH_BYTES) {
        const length = view(this.#unread).getUint32(at);
        if (
          length < MESSAGE_HEADER_BYTES + TAG_BYTES ||
          length > MAX_RECORD_BYTES
        ) {
          throw new ShareLinkError("The connection was damaged.");
        }
        const end = at + LENGTH_BYTES + length;
        if (this.#unread.length < end) break;
        messages.push(await this.#open(at + LENGTH_BYTES, end));
        at = end;
      }
      this.#unread = this.#unread.slice(at);
      return messages;
    });
  }

  async #open(start: number, end: number): Promise<ShareMessageV1> {
    let message: Uint8Array;
    try {
      message = new Uint8Array(
        await crypto.subtle.decrypt(
          { iv: counter(this.#received++), name: "AES-GCM" },
          this.#theirs.decrypt,
          copy(this.#unread.subarray(start, end)),
        ),
      );
    } catch {
      throw new ShareLinkError("The connection was tampered with.");
    }
    return {
      payload: message.subarray(MESSAGE_HEADER_BYTES),
      request: view(message).getUint32(1),
      type: message[0]!,
    };
  }

  /** One at a time and in order, whatever the caller does. */
  #inTurn<T>(which: "receive" | "send", work: () => Promise<T>): Promise<T> {
    const before = which === "send" ? this.#sending : this.#receiving;
    const now = before.then(async () => {
      if (this.#broken) throw new ShareLinkError("The connection has ended.");
      try {
        return await work();
      } catch (error) {
        this.#broken = true;
        throw error;
      }
    });
    const settled = now.catch(() => undefined);
    if (which === "send") this.#sending = settled;
    else this.#receiving = settled;
    return now;
  }
}

/** A message number as the 12 bytes AES-GCM wants. Never used twice. */
function counter(value: number): Bytes {
  const bytes = new Uint8Array(12);
  new DataView(bytes.buffer).setBigUint64(4, BigInt(value));
  return bytes;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function text(value: string): Bytes {
  return copy(new TextEncoder().encode(value));
}

function copy(bytes: Uint8Array): Bytes {
  return new Uint8Array(bytes);
}

function join(parts: readonly Uint8Array[]): Bytes {
  const all = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
