import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  generateSyncRecoveryKey,
  lockRecoveryKey,
  newPasskeyRequest,
  openPasskeySecret,
  passkeyOwnerProof,
  unlockRecoveryKey,
} from "./index.js";

interface Example {
  readonly appPrivateKey: string;
  readonly credentialId: string;
  readonly lockedKey: string;
  readonly nonce: string;
  readonly ownerProof: string;
  readonly recoveryKey: string;
  readonly sealedSecret: string;
  readonly secret: string;
  readonly signInId: string;
}

const example = JSON.parse(
  readFileSync(
    new URL("../../contracts/fixtures/passkey-sign-in.json", import.meta.url),
    "utf8",
  ),
) as Example;
const secret = Buffer.from(example.secret, "base64url");

test("matches the example every Teyrin app is checked against", () => {
  assert.deepEqual(
    openPasskeySecret(
      example.sealedSecret,
      example.signInId,
      example.appPrivateKey,
    ),
    secret,
  );
  assert.equal(
    lockRecoveryKey(
      example.recoveryKey,
      secret,
      example.credentialId,
      Buffer.from(example.nonce, "base64url"),
    ),
    example.lockedKey,
  );
  assert.equal(
    unlockRecoveryKey(example.lockedKey, secret, example.credentialId),
    example.recoveryKey,
  );
  assert.equal(passkeyOwnerProof(example.recoveryKey), example.ownerProof);
});

test("the wrong secret, passkey, sign-in or app opens nothing", () => {
  const other = Buffer.from(secret);
  other[0]! ^= 1;
  assert.throws(() =>
    unlockRecoveryKey(example.lockedKey, other, example.credentialId),
  );
  assert.throws(() =>
    unlockRecoveryKey(example.lockedKey, secret, "another_passkey"),
  );
  assert.throws(() =>
    openPasskeySecret(example.sealedSecret, "another", example.appPrivateKey),
  );
  assert.throws(() =>
    openPasskeySecret(
      example.sealedSecret,
      example.signInId,
      newPasskeyRequest().privateKey,
    ),
  );
  assert.throws(() => unlockRecoveryKey("AAAA", secret, "x"), /too short/u);
});

test("every request and every lock is new, and the server is shown only a hash", () => {
  const [one, two] = [newPasskeyRequest(), newPasskeyRequest()];
  assert.notEqual(one.privateKey, two.privateKey);
  assert.notEqual(one.verifier, two.verifier);
  assert.match(one.publicKey, /^[\w-]{87}$/u);
  assert.match(one.privateKey, /^[\w-]{43}$/u);
  assert.equal(
    one.verifierHash,
    createHash("sha256").update(one.verifier).digest("hex"),
  );
  const key = generateSyncRecoveryKey();
  assert.notEqual(
    lockRecoveryKey(key, secret, "passkey"),
    lockRecoveryKey(key, secret, "passkey"),
  );
  assert.notEqual(passkeyOwnerProof(key), example.ownerProof);
});
