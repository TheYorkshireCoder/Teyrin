import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { URL, fileURLToPath } from "node:url";

import { makeKeys, signFeed } from "./release-feed.mjs";
import {
  billingChannel,
  phoneLink,
  feedbackUrl,
  releaseChannel,
} from "./write-build-info.mjs";
// Compiled by the step before this one, from the code the app itself runs.
import { fetchVerifiedUpdateManifestV1 } from "../test-dist/src/main/app-update.js";

test("a feed signed by the release script is accepted by the app, and only with its own key", async () => {
  const folder = mkdtempSync(join(tmpdir(), "teyrin-release-feed-"));
  try {
    const mine = makeKeys(join(folder, "mine"));
    const other = makeKeys(join(folder, "other"));
    if (process.platform !== "win32") {
      assert.equal(statSync(mine.privateFile).mode & 0o777, 0o600);
    }
    assert.throws(() => makeKeys(join(folder, "mine")), /already exists/u);
    assert.throws(
      () => makeKeys(fileURLToPath(new URL(".", import.meta.url))),
      /outside the repository/u,
    );

    const channel = releaseChannel({
      TEYRIN_UPDATE_FEED_URL: "https://example.com/teyrin.json",
      TEYRIN_UPDATE_PUBLIC_KEY_FILE: mine.publicFile,
    });
    const manifest = {
      schemaVersion: 1,
      channel: "stable",
      version: "1.0.1",
      builtAt: "2026-12-24T00:00:00.000Z",
      commit: "abcdef123456",
      platform: "darwin",
      arch: "arm64",
      artifactUrl: "https://example.com/Teyrin.zip",
      artifactSha256: "a".repeat(64),
      artifactSizeBytes: 10,
    };
    const check = (privateFile) =>
      fetchVerifiedUpdateManifestV1({
        currentBuiltAt: "2026-12-23T00:00:00.000Z",
        currentVersion: "1.0.0",
        expectedArch: "arm64",
        expectedPlatform: "darwin",
        feedUrl: channel.feedUrl,
        fetcher: async () =>
          new globalThis.Response(
            JSON.stringify(
              signFeed(manifest, readFileSync(privateFile, "utf8")),
            ),
          ),
        publicKeyPem: channel.publicKeyPem,
      });
    assert.equal((await check(mine.privateFile)).manifest?.version, "1.0.1");
    assert.equal((await check(other.privateFile)).ok, false);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});

test("a build takes a feedback address only when it can open it safely", () => {
  assert.equal(feedbackUrl({}), undefined);
  assert.equal(
    feedbackUrl({ TEYRIN_FEEDBACK_URL: "mailto:help@example.com" }),
    "mailto:help@example.com",
  );
  assert.throws(
    () => feedbackUrl({ TEYRIN_FEEDBACK_URL: "http://example.com" }),
    /https: or mailto:/u,
  );
});

test("a build offers paid plans only with both settings, over HTTPS, and never holds the private key", () => {
  const folder = mkdtempSync(join(tmpdir(), "teyrin-billing-"));
  try {
    // Both keys can live in one folder, and neither replaces the other.
    makeKeys(folder);
    const keys = makeKeys(folder, "licence");
    const address = "https://billing.example.com";
    const settings = (url, file) => ({
      ...(url ? { TEYRIN_BILLING_URL: url } : {}),
      ...(file ? { TEYRIN_LICENCE_PUBLIC_KEY_FILE: file } : {}),
    });
    assert.equal(billingChannel({}), undefined);
    assert.throws(() => billingChannel(settings(address)), /or neither/u);
    assert.throws(
      () => billingChannel(settings(undefined, keys.publicFile)),
      /or neither/u,
    );
    assert.throws(
      () => billingChannel(settings("http://example.com", keys.publicFile)),
      /HTTPS/u,
    );
    assert.throws(
      () => billingChannel(settings(address, keys.privateFile)),
      /private key/u,
    );
    const channel = billingChannel(settings(address, keys.publicFile));
    assert.equal(channel.serviceUrl, address);
    assert.match(channel.publicKeyPem, /BEGIN PUBLIC KEY/u);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});

test("the phone link's address is https, or the build leaves it out", () => {
  const at = (address) => phoneLink({ TEYRIN_PHONE_LINK_URL: address });
  assert.equal(phoneLink({}), undefined);
  assert.deepEqual(at("https://link.example"), {
    relayUrl: "https://link.example",
    schemaVersion: 1,
  });
  assert.throws(() => at("http://link.example"), /https/u);
  assert.throws(() => at("https://link.example/path"), /alone/u);
});
