/**
 * The wire format between a phone, the hosted phone link and a computer.
 *
 * The link only passes bytes along. Everything a phone and a computer say to
 * each other is inside TLS that ends on those two devices, and the phone
 * accepts only the certificate named in the code it scanned. Nothing in this
 * file is secret, and nothing here is encryption.
 *
 * No Node or browser imports: the same code runs on Cloudflare Workers.
 */
export const LINK_PROTOCOL_V1 = "teyrin-link-v1";

export const LINK_FRAME_DATA = 1;
export const LINK_FRAME_CREDIT = 2;
export const LINK_FRAME_CLOSE = 3;
export const LINK_FRAME_OPEN = 4;

/** Most bytes one frame may carry. */
export const LINK_MAX_CHUNK_BYTES = 64 * 1024;
/** Bytes a sender may have on the way before the other end has read them. */
export const LINK_WINDOW_BYTES = 1024 * 1024;
/** How much has to be read before the reader says so. */
export const LINK_CREDIT_STEP_BYTES = 256 * 1024;

const STREAM_HEADER_BYTES = 5;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const LINK_ID_RE = /^[a-z2-7]{32}$/u;
/** Marks a pairing fingerprint as a certificate the phone must insist on. */
const CERTIFICATE_PREFIX = "cert_";

export interface LinkComputerFrameV1 {
  readonly payload: Uint8Array;
  readonly stream: number;
  readonly type: number;
}

export interface LinkPhoneFrameV1 {
  readonly payload: Uint8Array;
  readonly type: number;
}

const NOTHING = new Uint8Array(0);

function isPayloadValid(type: number, payload: Uint8Array): boolean {
  switch (type) {
    case LINK_FRAME_DATA:
      return payload.length > 0 && payload.length <= LINK_MAX_CHUNK_BYTES;
    case LINK_FRAME_CREDIT:
      return payload.length === 4;
    case LINK_FRAME_CLOSE:
    case LINK_FRAME_OPEN:
      return payload.length === 0;
    default:
      return false;
  }
}

/** Between the link and a computer: every frame names a connection. */
export function encodeComputerFrame(
  type: number,
  stream: number,
  payload: Uint8Array = NOTHING,
): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(STREAM_HEADER_BYTES + payload.length);
  frame[0] = type;
  new DataView(frame.buffer).setUint32(1, stream);
  frame.set(payload, STREAM_HEADER_BYTES);
  return frame;
}

export function decodeComputerFrame(
  frame: Uint8Array,
): LinkComputerFrameV1 | undefined {
  if (frame.length < STREAM_HEADER_BYTES) return undefined;
  const type = frame[0]!;
  const payload = frame.subarray(STREAM_HEADER_BYTES);
  if (!isPayloadValid(type, payload)) return undefined;
  const stream = new DataView(
    frame.buffer,
    frame.byteOffset,
    frame.byteLength,
  ).getUint32(1);
  return { payload, stream, type };
}

/** Between the link and a phone: one socket is one connection. */
export function encodePhoneFrame(
  type: number,
  payload: Uint8Array = NOTHING,
): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(1 + payload.length);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function decodePhoneFrame(
  frame: Uint8Array,
): LinkPhoneFrameV1 | undefined {
  if (frame.length < 1) return undefined;
  const type = frame[0]!;
  const payload = frame.subarray(1);
  return isPayloadValid(type, payload) ? { payload, type } : undefined;
}

export function encodeCredit(bytes: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, bytes);
  return payload;
}

export function decodeCredit(payload: Uint8Array): number {
  return new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  ).getUint32(0);
}

export function isLinkId(value: string): boolean {
  return LINK_ID_RE.test(value);
}

/**
 * A computer's address on the link: 160 bits of the hash of its public key.
 * It can't be guessed, and only the holder of the private key can answer on it.
 */
export function linkIdFromKeyHash(sha256: Uint8Array): string {
  let id = "";
  let bits = 0;
  let value = 0;
  for (const byte of sha256.subarray(0, 20)) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      id += BASE32[(value >> bits) & 31]!;
    }
  }
  return id;
}

/** What a computer signs to show that an address is its own. */
export function linkProofText(
  relayHost: string,
  linkId: string,
  nonce: string,
): string {
  return [LINK_PROTOCOL_V1, relayHost.toLowerCase(), linkId, nonce].join("\n");
}

/**
 * The address a phone is given. The name is never looked up: the phone reads
 * the link id from the front and the link's own address from the rest.
 */
export function linkServerUrl(relayUrl: string, linkId: string): string {
  return `https://${linkId}.${new URL(relayUrl).host}`;
}

export function certificateFingerprint(sha256Base64Url: string): string {
  return CERTIFICATE_PREFIX + sha256Base64Url;
}
