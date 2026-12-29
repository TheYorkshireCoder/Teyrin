import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CompanionAuthStoreV1 } from "../src/main/companion-auth.js";

function xorCodec() {
  return {
    encrypt: (plaintext: Buffer) => Buffer.from(plaintext).reverse(),
    decrypt: (ciphertext: Buffer) => Buffer.from(ciphertext).reverse(),
  };
}

test("CompanionAuthStoreV1 issues QR pairing, enforces expiry/single-use/lockout, persists vault, and revokes devices", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-auth-"));
  const vaultPath = join(tempDir, "companion-devices.enc");
  let currentNowMs = Date.parse("2026-11-27T10:00:00.000Z");
  const codec = xorCodec();

  try {
    const store = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
      now: () => new Date(currentNowMs),
    });

    const pairing = store.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    assert.ok(pairing.uri.startsWith("teyrin-pair://v1?"));
    assert.ok(pairing.qrPath.includes("M"));
    assert.ok(pairing.qrViewBoxSize > 21);

    // Wrong pairing code increments attempt counter and locks out after 5 tries.
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        () =>
          store.exchangePairingCode({
            pairingCode: "pair_wrong_" + "x".repeat(16),
            deviceName: "Pixel 8 Pro",
            platform: "android",
            appVersion: "1.0.0",
          }),
        /Pairing code is invalid/,
      );
    }
    await assert.rejects(
      () =>
        store.exchangePairingCode({
          pairingCode: pairing.payload.pairingCode,
          deviceName: "Pixel 8 Pro",
          platform: "android",
          appVersion: "1.0.0",
        }),
      /No active pairing code/,
    );

    // Expired pairing code fails cleanly.
    const pairing2 = store.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    currentNowMs += 2 * 60 * 1_000 + 1;
    await assert.rejects(
      () =>
        store.exchangePairingCode({
          pairingCode: pairing2.payload.pairingCode,
          deviceName: "Pixel 8 Pro",
          platform: "android",
          appVersion: "1.0.0",
        }),
      /Pairing code expired/,
    );

    // A link that is sent and pasted gets ten minutes, and no more.
    for (const [minutes, works] of [
      [9, true],
      [11, false],
    ] as const) {
      const sent = store.issuePairingSession(
        "https://teyrin-host.example.ts.net",
        "teyrin-host",
        undefined,
        true,
      );
      currentNowMs += minutes * 60 * 1_000;
      const exchange = store.exchangePairingCode({
        pairingCode: sent.payload.pairingCode,
        deviceName: "Pixel 8 Pro",
        platform: "android",
        appVersion: "1.0.0",
      });
      if (works) await store.revokeDevice((await exchange).deviceId);
      else await assert.rejects(exchange, /Pairing code expired/);
    }

    // Valid pairing exchanges once and rejects replay.
    const pairing3 = store.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const paired = await store.exchangePairingCode({
      pairingCode: pairing3.payload.pairingCode,
      deviceName: "Pixel 8 Pro",
      platform: "android",
      appVersion: "1.0.0",
    });
    assert.equal(paired.hostName, "teyrin-host");
    assert.ok(paired.accessToken.startsWith("tyc_"));

    await assert.rejects(
      () =>
        store.exchangePairingCode({
          pairingCode: pairing3.payload.pairingCode,
          deviceName: "Pixel 8 Pro",
          platform: "android",
          appVersion: "1.0.0",
        }),
      /No active pairing code/,
    );

    // Reloading vault from disk preserves host fingerprint and device authentication.
    const reloaded = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
      now: () => new Date(currentNowMs),
    });
    assert.equal(reloaded.getHostFingerprint(), store.getHostFingerprint());

    const authed = reloaded.authenticateBearer(`Bearer ${paired.accessToken}`);
    assert.equal(authed?.deviceId, paired.deviceId);
    assert.equal(authed?.deviceName, "Pixel 8 Pro");
    assert.equal(reloaded.authenticateBearer("Bearer " + "z".repeat(32)), null);

    // M4: Rotating a token persists the new tokenHash and expiresAt atomically
    // and never revives the superseded original token across restarts.
    const rotatedExpiresAt = new Date(
      currentNowMs + 60 * 60 * 1_000,
    ).toISOString();
    const rotated = await reloaded.rotateDeviceToken(
      paired.deviceId,
      rotatedExpiresAt,
    );
    assert.notEqual(rotated.accessToken, paired.accessToken);
    assert.equal(rotated.expiresAt, rotatedExpiresAt);

    const restarted = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
      now: () => new Date(currentNowMs),
    });
    assert.equal(
      restarted.authenticateBearer(`Bearer ${paired.accessToken}`),
      null,
      "superseded original token must not authenticate after restart",
    );
    const authedRotated = restarted.authenticateBearer(
      `Bearer ${rotated.accessToken}`,
    );
    assert.equal(authedRotated?.deviceId, paired.deviceId);
    assert.equal(
      restarted.getTokenExpiresAt(paired.deviceId),
      rotatedExpiresAt,
    );

    // An iPhone pairs beside it, and both are still known after a restart.
    const iphonePairing = restarted.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const iphone = await restarted.exchangePairingCode({
      pairingCode: iphonePairing.payload.pairingCode,
      deviceName: "iPhone",
      platform: "ios",
      appVersion: "1.0.0",
    });
    const withBoth = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
      now: () => new Date(currentNowMs),
    });
    assert.equal(
      withBoth.authenticateBearer(`Bearer ${iphone.accessToken}`)?.platform,
      "ios",
    );
    assert.ok(withBoth.authenticateBearer(`Bearer ${rotated.accessToken}`));

    // Revocation immediately blocks bearer authentication.
    assert.equal(await restarted.revokeDevice(paired.deviceId), true);
    assert.equal(
      restarted.authenticateBearer(`Bearer ${rotated.accessToken}`),
      null,
    );
  } finally {
    // The last-seen time is saved in the background, so a write can still land.
    await rm(tempDir, { force: true, maxRetries: 5, recursive: true });
  }
});

test("Deep review Finding 10: a single failed unlock preserves the encrypted paired-phone file on disk", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-unlock-"));
  const vaultPath = join(tempDir, "companion-devices.enc");
  const codec = xorCodec();
  try {
    const store = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
    });
    const pairing = store.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const paired = await store.exchangePairingCode({
      appVersion: "1.5.10",
      deviceName: "Pixel 9",
      pairingCode: pairing.payload.pairingCode,
      platform: "android",
    });
    assert.ok(store.authenticateBearer(`Bearer ${paired.accessToken}`));

    // Simulate one transient keychain lock / decryption failure:
    await assert.rejects(
      () =>
        CompanionAuthStoreV1.create({
          decrypt: () => {
            throw new Error("Keychain is temporarily locked");
          },
          encrypt: codec.encrypt,
          vaultPath,
        }),
      /Could not unlock paired phone store/u,
    );

    // Next reopen with working keychain MUST still have the paired phone intact:
    const recovered = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
    });
    assert.equal(
      recovered.authenticateBearer(`Bearer ${paired.accessToken}`)?.deviceId,
      paired.deviceId,
    );
  } finally {
    await rm(tempDir, { force: true, maxRetries: 5, recursive: true });
  }
});
