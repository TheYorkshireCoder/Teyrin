import {
  decodeComputerFrame,
  decodePhoneFrame,
  encodeComputerFrame,
  encodePhoneFrame,
  LINK_FRAME_CLOSE,
  LINK_FRAME_CREDIT,
  LINK_FRAME_DATA,
  LINK_FRAME_OPEN,
  linkIdFromKeyHash,
  linkProofText,
} from "@teyrin/companion-protocol/link";

/**
 * One computer and the phones talking to it. To the room, a guest's browser on
 * a shared project is just another phone.
 *
 * The room passes frames between them and keeps nothing: no message, no
 * address, no device name. What it carries is encrypted between the phone and
 * the computer, and it has no key to it. It holds no state of its own between
 * messages either, so the runtime can put it to sleep at any time.
 */
export const MAX_CONNECTIONS = 32;
/** Computers that have connected but not yet shown the address is theirs. */
const MAX_UNPROVEN = 4;
const MAX_HANDSHAKE_CHARS = 1024;

export const DAILY_BYTES = 5 * 1024 ** 3;
export const DAILY_MESSAGES = 500_000;
/** Saving on every message would cost more than the message. */
const SAVE_USAGE_EVERY = 2_000;

export const CLOSE_NORMAL = 1000;
export const CLOSE_BAD_FRAME = 1008;
export const CLOSE_REPLACED = 4000;
export const CLOSE_NOT_PROVEN = 4001;
export const CLOSE_COMPUTER_GONE = 4002;
export const CLOSE_DAILY_LIMIT = 4008;
/** Only for guests: a web page can't see why it was refused, only a close. */
export const CLOSE_COMPUTER_OFFLINE = 4003;
export const CLOSE_TOO_MANY = 4009;

export type RoomSocketState =
  | {
      readonly role: "unproven";
      readonly host: string;
      readonly linkId: string;
      readonly nonce: string;
    }
  | { readonly role: "computer"; readonly nextStream: number }
  | { readonly role: "phone"; readonly stream: number }
  /** Told to close. It can linger until the other end agrees. */
  | { readonly role: "gone" };

export interface RoomSocket {
  close(code: number, reason: string): void;
  send(data: string | Uint8Array): void;
  /** Kept with the socket while the room sleeps. */
  getState(): RoomSocketState | undefined;
  setState(state: RoomSocketState): void;
}

export interface RoomUsage {
  readonly bytes: number;
  readonly day: string;
  readonly messages: number;
}

export interface RoomHost {
  loadUsage(): RoomUsage | undefined;
  saveUsage(usage: RoomUsage): void;
  sockets(): readonly RoomSocket[];
  now(): number;
}

export type PhoneAdmission =
  | { readonly ok: true; readonly stream: number }
  | { readonly ok: false; readonly status: number; readonly error: string };

export class LinkRoom {
  readonly #host: RoomHost;
  #sinceSaved = 0;
  #usage: RoomUsage | undefined;

  public constructor(host: RoomHost) {
    this.#host = host;
  }

  /** A computer says it is `linkId`. It gets a question only it can answer. */
  public admitComputer(socket: RoomSocket, host: string, linkId: string): void {
    const unproven = this.#host
      .sockets()
      .filter(
        (other) => other !== socket && other.getState()?.role === "unproven",
      );
    const excess = 1 + unproven.length - MAX_UNPROVEN;
    for (const old of excess > 0 ? unproven.slice(0, excess) : []) {
      dismiss(old, CLOSE_NOT_PROVEN, "Took too long");
    }
    const nonce = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    socket.setState({ host, linkId, nonce, role: "unproven" });
    socket.send(JSON.stringify({ nonce, type: "challenge" }));
  }

  /** Whether a phone may connect. Called before its socket is accepted. */
  public checkPhone(): PhoneAdmission {
    const computer = this.#computer();
    const state = computer?.getState();
    if (!computer || state?.role !== "computer") {
      return { error: "computer_offline", ok: false, status: 503 };
    }
    if (this.#isOverLimit()) {
      return { error: "daily_limit", ok: false, status: 429 };
    }
    if (this.#phones().length >= MAX_CONNECTIONS) {
      return { error: "too_many_connections", ok: false, status: 429 };
    }
    // Numbers are never reused while a computer stays connected, so a late
    // frame can't reach the wrong phone.
    const stream = state.nextStream;
    if (stream > 0xffff_ffff) {
      this.#closePhones(CLOSE_COMPUTER_GONE, "The computer reconnected");
      dismiss(computer, CLOSE_REPLACED, "Connect again");
      return { error: "computer_offline", ok: false, status: 503 };
    }
    computer.setState({ nextStream: stream + 1, role: "computer" });
    return { ok: true, stream };
  }

  public admitPhone(socket: RoomSocket, stream: number): void {
    socket.setState({ role: "phone", stream });
    this.#computer()?.send(encodeComputerFrame(LINK_FRAME_OPEN, stream));
  }

  public async message(
    socket: RoomSocket,
    data: string | Uint8Array,
  ): Promise<void> {
    const state = socket.getState();
    switch (state?.role) {
      case "unproven":
        await this.#prove(socket, state, data);
        return;
      case "computer":
        this.#fromComputer(socket, data);
        return;
      case "phone":
        this.#fromPhone(socket, state.stream, data);
        return;
      default:
      // Sent before it knew it had been closed.
    }
  }

  public closed(socket: RoomSocket): void {
    const state = socket.getState();
    if (state?.role === "phone") {
      this.#computer()?.send(
        encodeComputerFrame(LINK_FRAME_CLOSE, state.stream),
      );
    } else if (state?.role === "computer") {
      this.#saveUsage();
      this.#closePhones(CLOSE_COMPUTER_GONE, "The computer disconnected");
    }
    socket.setState({ role: "gone" });
  }

  async #prove(
    socket: RoomSocket,
    state: Extract<RoomSocketState, { role: "unproven" }>,
    data: string | Uint8Array,
  ): Promise<void> {
    const answer =
      typeof data === "string" && data.length <= MAX_HANDSHAKE_CHARS
        ? parseProof(data)
        : undefined;
    if (!answer || !(await isProofValid(state, answer))) {
      dismiss(socket, CLOSE_NOT_PROVEN, "Not this computer's address");
      return;
    }
    // One question, one answer: a second message can't race the first.
    if (socket.getState()?.role !== "unproven") return;
    this.#closePhones(CLOSE_COMPUTER_GONE, "The computer reconnected");
    const old = this.#computer();
    if (old) dismiss(old, CLOSE_REPLACED, "Connected from somewhere else");
    socket.setState({ nextStream: 1, role: "computer" });
    socket.send(JSON.stringify({ type: "ready" }));
  }

  #fromComputer(socket: RoomSocket, data: string | Uint8Array): void {
    const frame =
      typeof data === "string" ? undefined : decodeComputerFrame(data);
    if (!frame || frame.type === LINK_FRAME_OPEN) {
      this.#closePhones(CLOSE_COMPUTER_GONE, "The computer disconnected");
      dismiss(socket, CLOSE_BAD_FRAME, "Unexpected message");
      return;
    }
    const phone = this.#phones().find((candidate) => {
      const state = candidate.getState();
      return state?.role === "phone" && state.stream === frame.stream;
    });
    // The phone may have gone while this was on its way.
    if (!phone || !this.#count(frame.payload.length)) return;
    if (frame.type === LINK_FRAME_CLOSE) {
      dismiss(phone, CLOSE_NORMAL, "Finished");
    } else {
      phone.send(encodePhoneFrame(frame.type, frame.payload));
    }
  }

  #fromPhone(
    socket: RoomSocket,
    stream: number,
    data: string | Uint8Array,
  ): void {
    const frame = typeof data === "string" ? undefined : decodePhoneFrame(data);
    if (
      !frame ||
      (frame.type !== LINK_FRAME_DATA && frame.type !== LINK_FRAME_CREDIT)
    ) {
      this.#computer()?.send(encodeComputerFrame(LINK_FRAME_CLOSE, stream));
      dismiss(socket, CLOSE_BAD_FRAME, "Unexpected message");
      return;
    }
    if (!this.#count(frame.payload.length)) return;
    this.#computer()?.send(
      encodeComputerFrame(frame.type, stream, frame.payload),
    );
  }

  #computer(): RoomSocket | undefined {
    return this.#host
      .sockets()
      .find((socket) => socket.getState()?.role === "computer");
  }

  #phones(): readonly RoomSocket[] {
    return this.#host
      .sockets()
      .filter((socket) => socket.getState()?.role === "phone");
  }

  #closePhones(code: number, reason: string): void {
    const computer = this.#computer();
    for (const phone of this.#phones()) {
      const state = phone.getState();
      if (state?.role === "phone") {
        computer?.send(encodeComputerFrame(LINK_FRAME_CLOSE, state.stream));
      }
      dismiss(phone, code, reason);
    }
  }

  #today(): RoomUsage {
    const day = new Date(this.#host.now()).toISOString().slice(0, 10);
    this.#usage ??= this.#host.loadUsage();
    if (this.#usage?.day !== day) {
      this.#usage = { bytes: 0, day, messages: 0 };
    }
    return this.#usage;
  }

  #isOverLimit(): boolean {
    const usage = this.#today();
    return usage.bytes >= DAILY_BYTES || usage.messages >= DAILY_MESSAGES;
  }

  /** Adds one message to today's total. False once the day's share is used. */
  #count(bytes: number): boolean {
    const usage = this.#today();
    this.#usage = {
      bytes: usage.bytes + bytes,
      day: usage.day,
      messages: usage.messages + 1,
    };
    this.#sinceSaved += 1;
    if (this.#isOverLimit()) {
      this.#saveUsage();
      this.#closePhones(CLOSE_DAILY_LIMIT, "Daily limit reached");
      return false;
    }
    if (this.#sinceSaved >= SAVE_USAGE_EVERY) this.#saveUsage();
    return true;
  }

  #saveUsage(): void {
    if (this.#sinceSaved === 0 || !this.#usage) return;
    this.#sinceSaved = 0;
    this.#host.saveUsage(this.#usage);
  }
}

/** Closes a socket and stops it counting as anyone straight away. */
function dismiss(socket: RoomSocket, code: number, reason: string): void {
  socket.setState({ role: "gone" });
  socket.close(code, reason);
}

interface Proof {
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly signature: Uint8Array<ArrayBuffer>;
}

function parseProof(raw: string): Proof | undefined {
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value?.["type"] !== "prove") return undefined;
    const publicKey = fromBase64Url(value["publicKey"]);
    const signature = fromBase64Url(value["signature"]);
    return publicKey?.length === 32 && signature?.length === 64
      ? { publicKey, signature }
      : undefined;
  } catch {
    return undefined;
  }
}

async function isProofValid(
  state: Extract<RoomSocketState, { role: "unproven" }>,
  proof: Proof,
): Promise<boolean> {
  try {
    const hash = await crypto.subtle.digest("SHA-256", proof.publicKey);
    if (linkIdFromKeyHash(new Uint8Array(hash)) !== state.linkId) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      proof.publicKey,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      proof.signature,
      new TextEncoder().encode(
        linkProofText(state.host, state.linkId, state.nonce),
      ),
    );
  } catch {
    return false;
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function fromBase64Url(value: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) {
    return undefined;
  }
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
