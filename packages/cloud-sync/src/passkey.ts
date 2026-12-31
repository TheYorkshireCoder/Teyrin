import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import { normalizeRecoveryKey } from "./crypto.js";

/**
 * The app's side of signing in with a passkey (`site/sign-in` is the page's,
 * `services/billing/src/passkeys.ts` the server's). The passkey gives a secret
 * that only its owner's devices can get, and that secret locks the key to their
 * synced chats. The server stores the locked key and never sees the secret.
 *
 * Android and iPhone have their own copies, checked against
 * `packages/contracts/fixtures/passkey-sign-in.json`.
 */

const NO_SALT = Buffer.alloc(32);
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const POINT_BYTES = 65;

export interface PasskeyRequestV1 {
  /** Opens what the page sealed. It never leaves the app. */
  readonly privateKey: string;
  readonly publicKey: string;
  /** Shown to the server at the end, to prove this app started the sign-in. */
  readonly verifier: string;
  readonly verifierHash: string;
}

export function newPasskeyRequest(): PasskeyRequestV1 {
  const pair = createECDH("prime256v1");
  pair.generateKeys();
  const verifier = randomBytes(32).toString("base64url");
  return {
    // A key with a leading zero would otherwise come out short.
    privateKey: Buffer.concat([
      Buffer.alloc(32 - pair.getPrivateKey().length),
      pair.getPrivateKey(),
    ]).toString("base64url"),
    publicKey: pair.getPublicKey().toString("base64url"),
    verifier,
    verifierHash: createHash("sha256").update(verifier).digest("hex"),
  };
}

/** The passkey's secret, as the sign-in page sealed it for this app. */
export function openPasskeySecret(
  sealed: string,
  signInId: string,
  privateKey: string,
): Buffer {
  const whole = Buffer.from(sealed, "base64url");
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(Buffer.from(privateKey, "base64url"));
  const shared = pair.computeSecret(whole.subarray(0, POINT_BYTES));
  const secret = open(
    derive(shared, `teyrin-passkey-handoff-v1\n${signInId}`),
    whole.subarray(POINT_BYTES),
  );
  if (secret.length !== 32)
    throw new Error("The passkey's secret is not valid.");
  return secret;
}

export function lockRecoveryKey(
  recoveryKey: string,
  secret: Uint8Array,
  credentialId: string,
  nonce: Uint8Array = randomBytes(NONCE_BYTES),
): string {
  const cipher = createCipheriv(
    "aes-256-gcm",
    derive(secret, "teyrin-passkey-chats-v1"),
    nonce,
  );
  cipher.setAAD(Buffer.from(credentialId, "utf8"));
  return Buffer.concat([
    nonce,
    cipher.update(recoveryKey, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
}

export function unlockRecoveryKey(
  locked: string,
  secret: Uint8Array,
  credentialId: string,
): string {
  const recoveryKey = open(
    derive(secret, "teyrin-passkey-chats-v1"),
    Buffer.from(locked, "base64url"),
    credentialId,
  ).toString("utf8");
  normalizeRecoveryKey(recoveryKey);
  return recoveryKey;
}

/**
 * Shows the server that this app holds the key to these chats, without giving
 * it anything that helps to open them.
 */
export function passkeyOwnerProof(recoveryKey: string): string {
  return derive(
    normalizeRecoveryKey(recoveryKey),
    "teyrin-passkey-owner-v1",
  ).toString("base64url");
}

function derive(secret: Uint8Array, purpose: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", secret, NO_SALT, Buffer.from(purpose, "utf8"), 32),
  );
}

/** nonce, then AES-256-GCM ciphertext, then its tag. */
function open(key: Buffer, sealed: Buffer, boundTo?: string): Buffer {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) {
    throw new Error("The sealed key is too short.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    sealed.subarray(0, NONCE_BYTES),
    { authTagLength: TAG_BYTES },
  );
  if (boundTo !== undefined) decipher.setAAD(Buffer.from(boundTo, "utf8"));
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  return Buffer.concat([
    decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES)),
    decipher.final(),
  ]);
}
