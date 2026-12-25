import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  checkReleaseChannel,
  downloadRelease,
  parseReleaseChannel,
  type ReleaseCheckEnvironment,
} from "../src/main/app-release-channel.js";
import type { RunCommand } from "../src/main/app-update.js";
import {
  countCrashes,
  crashLogPath,
  createReloadLimit,
  recordCrash,
} from "../src/main/crash-log.js";

const TEAM = "58RLF9J6YS";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const channel = {
  feedUrl: "https://updates.example.com/teyrin-mac-arm64.json",
  publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  schemaVersion: 1 as const,
};
const archive = Buffer.from("a zipped app");
const stamp = {
  builtAt: "2026-12-20T10:00:00.000Z",
  commit: "aaaaaaa",
  dirty: false,
  schemaVersion: 1 as const,
};
const newer = {
  ...stamp,
  builtAt: "2026-12-23T10:00:00.000Z",
  commit: "bbbbbbb",
};

function feed(change: Record<string, unknown> = {}, key = privateKey) {
  const manifestJson = JSON.stringify({
    arch: "arm64",
    artifactSha256: createHash("sha256").update(archive).digest("hex"),
    artifactSizeBytes: archive.length,
    artifactUrl: "https://updates.example.com/Teyrin.zip",
    builtAt: newer.builtAt,
    channel: "stable",
    commit: newer.commit,
    platform: "darwin",
    schemaVersion: 1,
    version: "0.9.1",
    ...change,
  });
  return {
    keyId: "k",
    manifestJson,
    signatureBase64: sign(null, Buffer.from(manifestJson), key).toString(
      "base64",
    ),
  };
}

const answering = (body: unknown, status = 200) =>
  (async () =>
    new Response(
      body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body),
      { status },
    )) as typeof fetch;

const signature = async () => ({
  identifier: "com.teyrin.desktop",
  teamId: TEAM,
  valid: true,
});

const env = (
  fetcher: typeof fetch,
  change: Partial<ReleaseCheckEnvironment> = {},
): ReleaseCheckEnvironment => ({
  arch: "arm64",
  currentStamp: stamp,
  currentVersion: "0.9.0",
  execPath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
  fetcher,
  home: "/Users/someone",
  isPackaged: true,
  platform: "darwin",
  readSignature: signature,
  settingsPath: "/nowhere",
  ...change,
});

test("a release channel needs an HTTPS feed and a public key", () => {
  assert.deepEqual(parseReleaseChannel(JSON.stringify(channel)), channel);
  for (const bad of [
    { ...channel, feedUrl: "http://updates.example.com/x.json" },
    { ...channel, publicKeyPem: "none" },
    { ...channel, schemaVersion: 2 },
  ]) {
    assert.equal(parseReleaseChannel(JSON.stringify(bad)), undefined);
  }
  assert.equal(parseReleaseChannel("nonsense"), undefined);
});

test("released copies are offered newer signed versions only", async () => {
  const state = async (body: unknown, change = {}, status = 200) =>
    (await checkReleaseChannel(channel, env(answering(body, status), change)))
      .status.state;
  const offered = await checkReleaseChannel(channel, env(answering(feed())));
  assert.equal(offered.status.state, "available");
  assert.equal(offered.status.candidate?.version, "0.9.1");
  assert.equal(offered.offer?.teamId, TEAM);

  assert.equal(
    await state(feed(), { currentVersion: "0.9.1", currentStamp: newer }),
    "up_to_date",
  );
  assert.equal(await state(feed(), { currentVersion: "1.0.0" }), "up_to_date");
  // Signed by someone else, altered, another platform, or unreachable.
  const other = generateKeyPairSync("ed25519").privateKey;
  assert.equal(await state(feed({}, other)), "blocked");
  assert.equal(
    await state({
      ...feed(),
      manifestJson: feed().manifestJson.replace("0.9.1", "9.9.9"),
    }),
    "blocked",
  );
  assert.equal(await state(feed({ arch: "x64" })), "blocked");
  assert.equal(await state({}, {}, 500), "blocked");
  // An unsigned copy has nothing to compare an update with.
  assert.equal(
    await state(feed(), { readSignature: async () => ({ valid: false }) }),
    "blocked",
  );
  assert.equal(await state(feed(), { isPackaged: false }), "unsupported");
});

test("Linux and Windows are told of a signed new version and nothing is installed", async () => {
  for (const platform of ["linux", "win32"] as const) {
    const asked: string[] = [];
    const answer = answering(feed({ arch: "x64", platform }));
    const check = await checkReleaseChannel(
      {
        ...channel,
        feedUrl: `https://updates.example.com/teyrin-${platform}-{arch}.json`,
      },
      env(
        (async (url: string, init: RequestInit) => {
          asked.push(url);
          return answer(url, init);
        }) as typeof fetch,
        { arch: "x64", execPath: "/opt/Teyrin/teyrin", platform },
      ),
    );
    assert.deepEqual(asked, [
      `https://updates.example.com/teyrin-${platform}-x64.json`,
    ]);
    assert.equal(check.status.state, "available");
    assert.equal(check.status.byHand, true);
    assert.equal(check.offer, undefined);
    // A Mac announcement is not news here.
    assert.equal(
      (await checkReleaseChannel(channel, env(answering(feed()), { platform })))
        .status.state,
      "blocked",
    );
  }
});

test("a download is installed only if it is exactly the announced app", async () => {
  const folder = mkdtempSync(join(tmpdir(), "teyrin-release-"));
  const { offer } = await checkReleaseChannel(channel, env(answering(feed())));
  assert.ok(offer);
  let unpacked = 0;
  const run: RunCommand = async (file, args) => {
    if (file === "/bin/rm") rmSync(args[1]!, { force: true, recursive: true });
    else {
      unpacked += 1;
      mkdirSync(join(args[3]!, "Teyrin.app"), { recursive: true });
    }
    return { code: 0, stderr: "", stdout: "" };
  };
  const base = {
    fetcher: answering(archive),
    folder,
    readSignature: signature,
    readStamp: () => newer,
    run,
  };
  try {
    const { discard, plan } = await downloadRelease(offer, base);
    assert.equal(plan.candidateStamp.commit, newer.commit);
    assert.equal(plan.currentApp, "/Applications/Teyrin.app");
    assert.ok(existsSync(plan.candidateApp));
    discard();
    assert.equal(unpacked, 1);

    for (const tampered of ["a zipped APP", "a zipped app and more", "a zip"]) {
      await assert.rejects(
        downloadRelease(offer, {
          ...base,
          fetcher: answering(Buffer.from(tampered)),
        }),
        /doesn't match the release/u,
      );
    }
    // Nothing that failed the check was ever unpacked.
    assert.equal(unpacked, 1);
    await assert.rejects(
      downloadRelease(offer, {
        ...base,
        readSignature: async () => ({
          identifier: "com.teyrin.desktop",
          teamId: "AAAAAAAAAA",
          valid: true,
        }),
      }),
      /isn't signed by Teyrin's developer/u,
    );
    await assert.rejects(
      downloadRelease(offer, { ...base, readStamp: () => stamp }),
      /isn't the one announced/u,
    );
    assert.deepEqual(readdirSync(folder), []);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});

test("crash records stay local, name the fault and hold no secrets", () => {
  const userData = mkdtempSync(join(tmpdir(), "teyrin-crash-"));
  try {
    assert.equal(countCrashes(userData), 0);
    const error = new TypeError(
      "Bad reply for sam@example.com with sk-ant-REDACTED",
    );
    error.stack = `TypeError: x\n    at run (/Users/sam/Teyrin/main.js:1:2)`;
    recordCrash(userData, "main", error, "0.9.0");
    recordCrash(userData, "window", "Window process crashed (code 5)", "0.9.0");
    assert.equal(countCrashes(userData), 2);
    const log = readFileSync(crashLogPath(userData), "utf8");
    assert.match(log, /TypeError: Bad reply/u);
    assert.match(log, /main\.js:1:2/u);
    assert.doesNotMatch(log, /sam|sk-ant/u);

    // A full log is set aside rather than growing for ever.
    writeFileSync(crashLogPath(userData), "x".repeat(300 * 1024));
    recordCrash(userData, "promise", undefined, "0.9.0");
    assert.equal(countCrashes(userData), 1);
  } finally {
    rmSync(userData, { force: true, recursive: true });
  }
});

test("a crashed window reloads itself twice, then asks", () => {
  const mayReload = createReloadLimit(2, 1_000);
  assert.deepEqual(
    [mayReload(0), mayReload(10), mayReload(20), mayReload(1_005)],
    [true, true, false, true],
  );
});
