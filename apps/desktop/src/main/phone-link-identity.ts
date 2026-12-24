import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { readFile, rename } from "node:fs/promises";

import type * as LinkModule from "@teyrin/companion-protocol/link" with {
  "resolution-mode": "import",
};

import { writePrivateFile } from "./private-files.js";

/**
 * What makes this computer itself on the hosted phone link.
 *
 * Two keys, made here and never sent anywhere: one shows the link that an
 * address belongs to this computer, the other encrypts what phones say to it.
 * A phone learns the second key's certificate from the code it scans, so the
 * link can't pretend to be this computer.
 */
export interface PhoneLinkIdentityV1 {
  readonly certificatePem: string;
  /** Given to a phone in the pairing code. */
  readonly fingerprint: string;
  readonly linkId: string;
  readonly linkPublicKey: string;
  readonly tlsPrivateKeyPem: string;
  prove(relayHost: string, nonce: string): string;
}

interface StoredIdentityV1 {
  readonly certificatePem: string;
  readonly linkPrivateKeyPem: string;
  readonly schemaVersion: 1;
  readonly tlsPrivateKeyPem: string;
}

export interface PhoneLinkIdentityOptionsV1 {
  readonly decrypt: (ciphertext: Buffer) => Buffer;
  readonly encrypt: (plaintext: Buffer) => Buffer;
  readonly path: string;
  /**
   * Whether to start again if the file can't be read, as after a keychain
   * reset. A new identity cuts off every phone paired with the old one, so
   * only when there are none.
   */
  readonly replaceUnreadable?: boolean;
}

/** Reads this computer's identity, making one the first time. */
export async function loadPhoneLinkIdentity(
  options: PhoneLinkIdentityOptionsV1,
): Promise<PhoneLinkIdentityV1> {
  const link = await import("@teyrin/companion-protocol/link");
  let sealed: Buffer | undefined;
  try {
    sealed = await readFile(options.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (sealed) {
    let stored: Partial<StoredIdentityV1> | undefined;
    try {
      stored = JSON.parse(
        options.decrypt(sealed).toString("utf8"),
      ) as Partial<StoredIdentityV1>;
    } catch {
      if (!options.replaceUnreadable) {
        throw new Error(
          "Teyrin can't read this computer's phone connection key. Remove your paired phones, then connect again.",
        );
      }
      await rename(options.path, `${options.path}.unreadable`);
    }
    if (stored) {
      if (stored.schemaVersion !== 1) {
        throw new Error("This phone link key was made by a newer Teyrin.");
      }
      return toIdentity(stored as StoredIdentityV1, link);
    }
  }
  const created = createStoredIdentity();
  await writePrivateFile(
    options.path,
    options.encrypt(Buffer.from(JSON.stringify(created), "utf8")),
  );
  return toIdentity(created, link);
}

function createStoredIdentity(): StoredIdentityV1 {
  const pem = { format: "pem", type: "pkcs8" } as const;
  const tls = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    certificatePem: selfSignedCertificate(tls.privateKey, tls.publicKey),
    linkPrivateKeyPem: generateKeyPairSync("ed25519")
      .privateKey.export(pem)
      .toString(),
    schemaVersion: 1,
    tlsPrivateKeyPem: tls.privateKey.export(pem).toString(),
  };
}

function toIdentity(
  stored: StoredIdentityV1,
  link: typeof LinkModule,
): PhoneLinkIdentityV1 {
  const privateKey = createPrivateKey(stored.linkPrivateKeyPem);
  const linkPublicKey = createPublicKey(privateKey).export({
    format: "jwk",
  }).x!;
  const linkId = link.linkIdFromKeyHash(
    sha256(Buffer.from(linkPublicKey, "base64url")),
  );
  const certificate = new X509Certificate(stored.certificatePem);
  return {
    certificatePem: stored.certificatePem,
    fingerprint: link.certificateFingerprint(
      sha256(certificate.raw).toString("base64url"),
    ),
    linkId,
    linkPublicKey,
    prove: (relayHost, nonce) =>
      sign(
        null,
        Buffer.from(link.linkProofText(relayHost, linkId, nonce), "utf8"),
        privateKey,
      ).toString("base64url"),
    tlsPrivateKeyPem: stored.tlsPrivateKeyPem,
  };
}

function sha256(value: Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

// A certificate that says only "Teyrin" and carries the public key. Nothing
// looks at its name or dates: the phone compares the whole certificate with
// the one it was given. Node can read certificates but not make them, and this
// is the whole of what is needed, so it isn't worth a dependency.
const DER_SEQUENCE = 0x30;
const DER_SET = 0x31;
const DER_INTEGER = 0x02;
const DER_BIT_STRING = 0x03;
const DER_UTF8 = 0x0c;
const DER_UTC_TIME = 0x17;
const DER_VERSION = 0xa0;
/** 1.2.840.10045.4.3.2, ECDSA with SHA-256. */
const ECDSA_SHA256 = Buffer.from("06082a8648ce3d040302", "hex");
/** 2.5.4.3, common name. */
const COMMON_NAME = Buffer.from("0603550403", "hex");

function der(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

function selfSignedCertificate(
  privateKey: KeyObject,
  publicKey: KeyObject,
): string {
  const serial = randomBytes(16);
  // Positive, and no leading zero byte to trim.
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const algorithm = der(DER_SEQUENCE, ECDSA_SHA256);
  const name = der(
    DER_SEQUENCE,
    der(
      DER_SET,
      der(DER_SEQUENCE, COMMON_NAME, der(DER_UTF8, Buffer.from("Teyrin"))),
    ),
  );
  const body = der(
    DER_SEQUENCE,
    der(DER_VERSION, der(DER_INTEGER, Buffer.from([2]))),
    der(DER_INTEGER, serial),
    algorithm,
    name,
    der(
      DER_SEQUENCE,
      der(DER_UTC_TIME, Buffer.from("260101000000Z")),
      der(DER_UTC_TIME, Buffer.from("491231235959Z")),
    ),
    name,
    publicKey.export({ format: "der", type: "spki" }),
  );
  const signature = sign("sha256", body, privateKey);
  const certificate = der(
    DER_SEQUENCE,
    body,
    algorithm,
    der(DER_BIT_STRING, Buffer.from([0]), signature),
  );
  return new X509Certificate(certificate).toString();
}
