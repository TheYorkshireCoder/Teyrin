import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  certificateFingerprint,
  decodeComputerFrame,
  decodeCredit,
  decodePhoneFrame,
  encodeComputerFrame,
  encodeCredit,
  encodePhoneFrame,
  isLinkId,
  LINK_FRAME_CLOSE,
  LINK_FRAME_CREDIT,
  LINK_FRAME_DATA,
  LINK_MAX_CHUNK_BYTES,
  linkIdFromKeyHash,
  linkProofText,
  linkServerUrl,
} from "./link.js";
import { encodePairingUri, parsePairingUri } from "./index.js";

test("frames survive the trip, and anything malformed is refused", () => {
  const payload = Uint8Array.from([1, 2, 3]);
  // From the middle of a larger buffer, as a socket may hand it over.
  const padded = Uint8Array.from([
    9,
    ...encodeComputerFrame(LINK_FRAME_DATA, 0xfffffffe, payload),
  ]);
  assert.deepEqual(decodeComputerFrame(padded.subarray(1)), {
    payload,
    stream: 0xfffffffe,
    type: LINK_FRAME_DATA,
  });
  assert.deepEqual(
    decodePhoneFrame(encodePhoneFrame(LINK_FRAME_DATA, payload)),
    { payload, type: LINK_FRAME_DATA },
  );
  assert.equal(decodeCredit(encodeCredit(262_144)), 262_144);

  const tooLong = new Uint8Array(LINK_MAX_CHUNK_BYTES + 1);
  for (const frame of [
    new Uint8Array(0),
    encodePhoneFrame(99),
    encodePhoneFrame(LINK_FRAME_DATA),
    encodePhoneFrame(LINK_FRAME_DATA, tooLong),
    encodePhoneFrame(LINK_FRAME_CREDIT, payload),
    encodePhoneFrame(LINK_FRAME_CLOSE, payload),
  ]) {
    assert.equal(decodePhoneFrame(frame), undefined);
  }
  assert.equal(decodeComputerFrame(new Uint8Array(4)), undefined);
});

test("an address comes from the key, and a pairing code carries it", () => {
  const hash = createHash("sha256").update("key").digest();
  const linkId = linkIdFromKeyHash(hash);
  assert.equal(isLinkId(linkId), true);
  assert.equal(linkIdFromKeyHash(new Uint8Array(32)), "a".repeat(32));
  assert.equal(linkIdFromKeyHash(new Uint8Array(32).fill(255)), "7".repeat(32));
  assert.equal(isLinkId(linkId.toUpperCase()), false);
  assert.equal(
    linkProofText("LINK.example", linkId, "n"),
    `teyrin-link-v1\nlink.example\n${linkId}\nn`,
  );

  const pairing = {
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    fingerprint: certificateFingerprint(hash.toString("base64url")),
    hostName: "Mac",
    pairingCode: "pair_" + "x".repeat(32),
    serverUrl: linkServerUrl("https://link.example", linkId),
    version: 1 as const,
  };
  assert.equal(pairing.serverUrl, `https://${linkId}.link.example`);
  assert.deepEqual(parsePairingUri(encodePairingUri(pairing)), pairing);
});
