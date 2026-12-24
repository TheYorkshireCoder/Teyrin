import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  APP_UPDATE_SWAP_SCRIPT,
  appBundleFromExecPath,
  checkForAppUpdate,
  fetchVerifiedUpdateManifestV1,
  findUpdateBundles,
  isNewerBuild,
  loadAppUpdateSettings,
  parseBuildStamp,
  parseFeedbackUrl,
  parseCodesignDetails,
  readBuildStampFromBundle,
  readCodeSignature,
  saveAppUpdateSettings,
  stageAppUpdate,
  verifySignedUpdateFeedV1,
  verifyUpdateArtifactBytesV1,
  type AppUpdateEnvironment,
  type BuildStampV1,
  type CodeSignatureV1,
  type RunCommand,
  type SignedUpdateEnvelopeV1,
  type SignedUpdateManifestV1,
} from "../src/main/app-update.js";

const TEAM = "58RLF9J6YS";

function stamp(commit: string, builtAt: string): BuildStampV1 {
  return { builtAt, commit, dirty: false, schemaVersion: 1 };
}

function makeApp(path: string, buildStamp?: BuildStampV1, marker = "v"): void {
  const main = join(path, "Contents", "Resources", "app", "dist", "main");
  mkdirSync(main, { recursive: true });
  mkdirSync(join(path, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(path, "Contents", "MacOS", "Teyrin"), marker);
  if (buildStamp) {
    writeFileSync(join(main, "build-info.json"), JSON.stringify(buildStamp));
  }
}

function signedBy(
  teams: Record<string, CodeSignatureV1>,
): (bundle: string) => Promise<CodeSignatureV1> {
  return async (bundle) => {
    for (const [suffix, signature] of Object.entries(teams)) {
      if (bundle.includes(suffix)) return signature;
    }
    return { identifier: "com.teyrin.desktop", teamId: TEAM, valid: true };
  };
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "teyrin-update-")));
  const applications = join(root, "Applications");
  const installed = join(applications, "Teyrin.app");
  const release = join(
    root,
    "home",
    "Developer",
    "Teyrin",
    "apps",
    "desktop",
    "release",
  );
  mkdirSync(release, { recursive: true });
  writeFileSync(
    join(
      root,
      "home",
      "Developer",
      "Teyrin",
      "apps",
      "desktop",
      "package.json",
    ),
    "{}",
  );
  makeApp(installed, stamp("aaaaaaa", "2026-12-01T10:00:00.000Z"), "old");
  const env: AppUpdateEnvironment = {
    currentStamp: stamp("aaaaaaa", "2026-12-01T10:00:00.000Z"),
    execPath: join(installed, "Contents", "MacOS", "Teyrin"),
    home: join(root, "home"),
    isPackaged: true,
    platform: "darwin",
    readSignature: signedBy({}),
    settingsPath: join(root, "userData", "app-update.json"),
  };
  return { applications, env, installed, release, root };
}

test("build stamps are parsed strictly", () => {
  assert.deepEqual(
    parseBuildStamp(
      JSON.stringify({
        branch: "fix/review-findings",
        builtAt: "2026-12-08T09:00:00.000Z",
        commit: "c16d163abcde",
        dirty: true,
        schemaVersion: 1,
      }),
    ),
    {
      branch: "fix/review-findings",
      builtAt: "2026-12-08T09:00:00.000Z",
      commit: "c16d163abcde",
      dirty: true,
      schemaVersion: 1,
    },
  );
  assert.equal(parseBuildStamp("not json"), undefined);
  assert.equal(
    parseBuildStamp(
      JSON.stringify({ builtAt: "x", commit: "abcdef1", schemaVersion: 1 }),
    ),
    undefined,
  );
  assert.equal(
    parseBuildStamp(
      JSON.stringify({
        builtAt: "2026-12-08T09:00:00Z",
        commit: "$(rm -rf)",
        schemaVersion: 1,
      }),
    ),
    undefined,
  );
  assert.equal(
    parseBuildStamp(
      JSON.stringify({
        builtAt: "2026-12-08T09:00:00Z",
        commit: "abcdef1",
        schemaVersion: 2,
      }),
    ),
    undefined,
  );
});

test("bundle paths, codesign details and build order", () => {
  assert.equal(
    appBundleFromExecPath("/Applications/Teyrin.app/Contents/MacOS/Teyrin"),
    "/Applications/Teyrin.app",
  );
  assert.equal(appBundleFromExecPath("/usr/local/bin/electron"), undefined);
  assert.deepEqual(
    parseCodesignDetails(
      "Executable=/x\nIdentifier=com.teyrin.desktop\nFormat=app bundle\nTeamIdentifier=58RLF9J6YS\n",
    ),
    { identifier: "com.teyrin.desktop", teamId: TEAM },
  );
  assert.deepEqual(
    parseCodesignDetails("Identifier=Electron\nTeamIdentifier=not set\n"),
    { identifier: "Electron" },
  );
  const older = stamp("aaaaaaa", "2026-12-01T10:00:00.000Z");
  const newer = stamp("bbbbbbb", "2026-12-02T10:00:00.000Z");
  assert.equal(isNewerBuild(newer, older), true);
  assert.equal(isNewerBuild(older, newer), false);
  assert.equal(isNewerBuild(older, older), false);
  assert.equal(isNewerBuild(older, undefined), true);
});

test("finds builds in electron-builder layouts and ignores symlinks", () => {
  const { release, root } = fixture();
  try {
    makeApp(join(release, "mac-arm64", "Teyrin.app"));
    mkdirSync(join(release, "mac"), { recursive: true });
    symlinkSync(
      join(release, "mac-arm64", "Teyrin.app"),
      join(release, "mac", "Teyrin.app"),
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.deepEqual(findUpdateBundles(release), [
      join(release, "mac-arm64", "Teyrin.app"),
    ]);
    assert.deepEqual(findUpdateBundles("relative/path"), []);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("settings keep only an absolute folder", () => {
  const { env, root } = fixture();
  try {
    assert.deepEqual(loadAppUpdateSettings(env.settingsPath), {
      schemaVersion: 1,
    });
    saveAppUpdateSettings(env.settingsPath, {
      folder: "/tmp/builds",
      schemaVersion: 1,
    });
    assert.deepEqual(loadAppUpdateSettings(env.settingsPath), {
      folder: "/tmp/builds",
      schemaVersion: 1,
    });
    assert.throws(() =>
      saveAppUpdateSettings(env.settingsPath, {
        folder: "builds",
        schemaVersion: 1,
      }),
    );
    writeFileSync(
      env.settingsPath,
      JSON.stringify({ folder: "x", schemaVersion: 1 }),
    );
    assert.deepEqual(loadAppUpdateSettings(env.settingsPath), {
      schemaVersion: 1,
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("update check: unsupported, no build, up to date and available", async () => {
  const { env, installed, release, root } = fixture();
  try {
    assert.equal(
      (await checkForAppUpdate({ ...env, platform: "win32" })).status.state,
      "unsupported",
    );
    assert.equal(
      (await checkForAppUpdate({ ...env, isPackaged: false })).status.state,
      "unsupported",
    );
    assert.equal(
      (await checkForAppUpdate({ ...env, home: join(root, "nowhere") })).status
        .state,
      "no_folder",
    );

    const empty = await checkForAppUpdate(env);
    assert.equal(empty.status.state, "no_build");
    assert.equal(
      empty.status.folder,
      release,
      "finds the checkout's release folder by itself",
    );
    assert.equal(empty.status.folderChosen, false);

    makeApp(join(release, "mac-arm64", "Teyrin.app"));
    assert.match(
      (await checkForAppUpdate(env)).status.message,
      /made before Teyrin could update/,
    );

    makeApp(
      join(release, "mac-arm64", "Teyrin.app"),
      stamp("aaaaaaa", "2026-12-01T10:00:00.000Z"),
    );
    assert.equal((await checkForAppUpdate(env)).status.state, "up_to_date");

    makeApp(
      join(release, "mac-arm64", "Teyrin.app"),
      stamp("bbbbbbb", "2026-12-08T10:00:00.000Z"),
    );
    const ready = await checkForAppUpdate(env);
    assert.equal(ready.status.state, "available");
    assert.equal(ready.status.candidate?.commit, "bbbbbbb");
    assert.deepEqual(ready.plan, {
      candidateApp: join(release, "mac-arm64", "Teyrin.app"),
      candidateStamp: stamp("bbbbbbb", "2026-12-08T10:00:00.000Z"),
      currentApp: installed,
      teamId: TEAM,
    });

    // A chosen folder that is the installed app itself is never an update.
    saveAppUpdateSettings(env.settingsPath, {
      folder: installed,
      schemaVersion: 1,
    });
    assert.equal((await checkForAppUpdate(env)).status.state, "no_build");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("update check blocks unsigned installs, other teams and other apps", async () => {
  const { env, release, root } = fixture();
  try {
    makeApp(
      join(release, "mac-arm64", "Teyrin.app"),
      stamp("bbbbbbb", "2026-12-08T10:00:00.000Z"),
    );
    const unsignedInstall = await checkForAppUpdate({
      ...env,
      readSignature: signedBy({
        Applications: { identifier: "com.teyrin.desktop", valid: true },
      }),
    });
    assert.equal(unsignedInstall.status.state, "blocked");
    assert.equal(unsignedInstall.plan, undefined);

    const otherTeam = await checkForAppUpdate({
      ...env,
      readSignature: signedBy({
        release: {
          identifier: "com.teyrin.desktop",
          teamId: "ZZZZZZZZZZ",
          valid: true,
        },
      }),
    });
    assert.equal(otherTeam.status.state, "blocked");
    assert.match(otherTeam.status.message, /different developer/);

    const otherApp = await checkForAppUpdate({
      ...env,
      readSignature: signedBy({
        release: { identifier: "com.example.other", teamId: TEAM, valid: true },
      }),
    });
    assert.match(otherApp.status.message, /isn't Teyrin/);

    const broken = await checkForAppUpdate({
      ...env,
      readSignature: signedBy({
        release: { problem: "a sealed resource is missing", valid: false },
      }),
    });
    assert.match(broken.status.message, /sealed resource is missing/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

function fakeRun(): RunCommand {
  return async (file, args) => {
    if (file === "/usr/bin/ditto") {
      cpSync(args[0]!, args[1]!, { recursive: true });
      return { code: 0, stderr: "", stdout: "" };
    }
    if (file === "/bin/rm") {
      rmSync(args[1]!, { force: true, recursive: true });
      return { code: 0, stderr: "", stdout: "" };
    }
    throw new Error(`unexpected command ${file}`);
  };
}

test("staging re-checks the copied build before the swap helper starts", async () => {
  const { applications, env, installed, release, root } = fixture();
  try {
    const candidateApp = join(release, "mac-arm64", "Teyrin.app");
    const candidateStamp = stamp("bbbbbbb", "2026-12-08T10:00:00.000Z");
    makeApp(candidateApp, candidateStamp, "new");
    const plan = {
      candidateApp,
      candidateStamp,
      currentApp: installed,
      teamId: TEAM,
    };
    const userData = join(root, "userData");

    const started: string[][] = [];
    const scheduled = await stageAppUpdate(plan, {
      pid: 4242,
      readSignature: env.readSignature!,
      relaunch: true,
      run: fakeRun(),
      startHelper: (script, args) => started.push([script, ...args]),
      userData,
    });
    assert.equal(started.length, 1);
    assert.equal(started[0]![1], "4242");
    assert.equal(started[0]![2], installed);
    assert.equal(started[0]![3], scheduled.stagedApp);
    assert.equal(started[0]![5], "1");
    assert.ok(
      scheduled.stagedApp.startsWith(join(applications, ".Teyrin-update-")),
    );
    assert.equal(readFileSync(started[0]![0]!, "utf8"), APP_UPDATE_SWAP_SCRIPT);

    // A build swapped in the folder after the check is refused and cleaned up.
    const changed = await stageAppUpdate(
      { ...plan, candidateStamp: stamp("ccccccc", "2026-12-09T10:00:00.000Z") },
      {
        pid: 1,
        readSignature: env.readSignature!,
        relaunch: false,
        run: fakeRun(),
        startHelper: () => assert.fail("must not start"),
        userData,
      },
    ).then(
      () => undefined,
      (error: Error) => error,
    );
    assert.match(String(changed), /changed while it was being copied/);

    const wrongTeam = await stageAppUpdate(plan, {
      pid: 1,
      readSignature: async () => ({
        identifier: "com.teyrin.desktop",
        teamId: "ZZZZZZZZZZ",
        valid: true,
      }),
      relaunch: false,
      run: fakeRun(),
      startHelper: () => assert.fail("must not start"),
      userData,
    }).then(
      () => undefined,
      (error: Error) => error,
    );
    assert.match(String(wrongTeam), /signature check/);
    const leftovers = readdirSync(applications).filter((name) =>
      name.startsWith(".Teyrin-update-"),
    );
    assert.equal(leftovers.length, 1, "only the first, scheduled copy remains");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test(
  "swap helper keeps the old copy and moves the new one in",
  { skip: process.platform === "win32" },
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "teyrin-swap-")));
    try {
      const current = join(root, "Applications", "Teyrin.app");
      const staged = join(root, "Applications", ".Teyrin-update-1.app");
      const backup = join(root, "userData", "previous-version", "Teyrin.app");
      const log = join(root, "userData", "logs", "app-update.log");
      const script = join(root, "swap.sh");
      makeApp(current, undefined, "old");
      makeApp(staged, undefined, "new");
      writeFileSync(script, APP_UPDATE_SWAP_SCRIPT, { mode: 0o700 });
      // A process that has already exited stands in for the quitting app.
      const gone = spawnSync("/bin/sh", ["-c", "echo $$"], {
        encoding: "utf8",
      });
      const pid = gone.stdout.trim();

      const ok = spawnSync("/bin/sh", [
        script,
        pid,
        current,
        staged,
        backup,
        "0",
        log,
      ]);
      assert.equal(ok.status, 0, readFileSync(log, "utf8"));
      assert.equal(
        readFileSync(join(current, "Contents", "MacOS", "Teyrin"), "utf8"),
        "new",
      );
      assert.equal(
        readFileSync(join(backup, "Contents", "MacOS", "Teyrin"), "utf8"),
        "old",
      );
      assert.equal(existsSync(staged), false);
      assert.match(readFileSync(log, "utf8"), /update: installed/);

      // If the new copy cannot be moved in, the previous one goes back.
      const failed = spawnSync("/bin/sh", [
        script,
        pid,
        current,
        join(root, "missing.app"),
        backup,
        "0",
        log,
      ]);
      assert.equal(failed.status, 1);
      assert.equal(
        readFileSync(join(current, "Contents", "MacOS", "Teyrin"), "utf8"),
        "new",
      );
      assert.match(readFileSync(log, "utf8"), /restoring the previous one/);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test("H3: rejects control chars in paths, clears spoofed teamId, pins Apple anchor, and verifies signature before reading ASAR", async () => {
  assert.equal(
    appBundleFromExecPath("/Applications/Teyrin.app\n/Contents/MacOS/Teyrin"),
    undefined,
  );
  assert.equal(
    appBundleFromExecPath("/Applications/Teyrin.app\0/Contents/MacOS/Teyrin"),
    undefined,
  );
  assert.deepEqual(
    findUpdateBundles("/tmp/builds\r\nTeamIdentifier=FAKE123456"),
    [],
  );
  assert.equal(readBuildStampFromBundle("/tmp/Teyrin.app\n"), undefined);

  assert.deepEqual(
    parseCodesignDetails(
      [
        "Executable=/tmp/foo",
        "   TeamIdentifier=SPOOF12345",
        "Identifier=com.teyrin.desktop",
        "TeamIdentifier=58RLF9J6YS",
        "TeamIdentifier=not set",
      ].join("\n"),
    ),
    { identifier: "com.teyrin.desktop" },
  );

  // readCodeSignature verifies designated requirement pinning Apple certificate anchor.
  const commands: { file: string; args: readonly string[] }[] = [];
  const validPinned = await readCodeSignature(
    "/Applications/Teyrin.app",
    async (file, args) => {
      commands.push({ file, args });
      if (args.includes("-dv")) {
        return {
          code: 0,
          stderr:
            "Executable=/Applications/Teyrin.app/Contents/MacOS/Teyrin\nIdentifier=com.teyrin.desktop\nTeamIdentifier=58RLF9J6YS\n",
          stdout: "",
        };
      }
      return { code: 0, stderr: "", stdout: "" };
    },
  );
  assert.equal(validPinned.valid, true);
  assert.equal(validPinned.teamId, TEAM);
  assert.ok(
    commands.some((entry) => {
      const rIndex = entry.args.indexOf("-R");
      return (
        rIndex >= 0 &&
        entry.args[rIndex + 1] ===
          '=anchor apple generic and identifier "com.teyrin.desktop" and certificate leaf[subject.OU] = "58RLF9J6YS"'
      );
    }),
  );

  const rejectedAnchor = await readCodeSignature(
    "/Applications/Teyrin.app",
    async (_file, args) => {
      if (args.includes("-dv")) {
        return {
          code: 0,
          stderr: "Identifier=com.teyrin.desktop\nTeamIdentifier=58RLF9J6YS\n",
          stdout: "",
        };
      }
      if (args.includes("-R")) {
        return {
          code: 3,
          stderr:
            "test-req: code failed to satisfy specified code requirement(s)",
          stdout: "",
        };
      }
      return { code: 0, stderr: "", stdout: "" };
    },
  );
  assert.equal(rejectedAnchor.valid, false);
  assert.match(rejectedAnchor.problem ?? "", /failed to satisfy/);

  const badPathSig = await readCodeSignature("/Applications/Teyrin\n.app");
  assert.equal(badPathSig.valid, false);

  // checkForAppUpdate must verify offered bundle signature BEFORE reading build-info.json.
  const { env, release, root } = fixture();
  try {
    const candidate = join(release, "mac-arm64", "Teyrin.app");
    makeApp(candidate, stamp("bbbbbbb", "2026-12-08T10:00:00.000Z"));
    let readStampCalls = 0;
    const blocked = await checkForAppUpdate({
      ...env,
      readSignature: signedBy({
        release: {
          identifier: "com.teyrin.desktop",
          teamId: "ZZZZZZZZZZ",
          valid: true,
        },
      }),
      readStamp: (bundle) => {
        readStampCalls += 1;
        return readBuildStampFromBundle(bundle);
      },
    });
    assert.equal(blocked.status.state, "blocked");
    assert.equal(
      readStampCalls,
      0,
      "must never read ASAR stamp of untrusted/unverified bundle",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("signed update feed verifies Ed25519 signature, SHA-256 bytes, HTTPS enforcement, and anti-downgrade", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey
    .export({ format: "pem", type: "spki" })
    .toString();
  const artifactBytes = Buffer.from("signed-release-artifact-payload", "utf8");
  const artifactSha256 = createHash("sha256")
    .update(artifactBytes)
    .digest("hex");

  const signManifest = (
    manifest: SignedUpdateManifestV1,
  ): SignedUpdateEnvelopeV1 => {
    const manifestJson = JSON.stringify(manifest);
    const sig = sign(null, Buffer.from(manifestJson, "utf8"), privateKey);
    return {
      keyId: "key-beta-1",
      manifestJson,
      signatureBase64: sig.toString("base64"),
    };
  };

  const validManifest: SignedUpdateManifestV1 = {
    arch: "arm64",
    artifactSha256,
    artifactSizeBytes: artifactBytes.byteLength,
    artifactUrl: "https://updates.teyrin.dev/beta/Teyrin-0.2.0-arm64.dmg",
    builtAt: "2026-12-20T09:00:00.000Z",
    channel: "beta",
    commit: "deadbeef1234",
    platform: "darwin",
    schemaVersion: 1,
    version: "0.2.0",
  };
  const validEnvelope = signManifest(validManifest);

  const ok = verifySignedUpdateFeedV1({
    currentBuiltAt: "2026-12-19T09:00:00.000Z",
    currentVersion: "0.1.0",
    envelope: validEnvelope,
    expectedArch: "arm64",
    expectedPlatform: "darwin",
    publicKeyPem,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.manifest?.version, "0.2.0");
  assert.equal(
    verifyUpdateArtifactBytesV1(artifactBytes, ok.manifest!).ok,
    true,
  );
  assert.equal(
    verifyUpdateArtifactBytesV1(
      Buffer.from("tampered-artifact-payload-bytes"),
      ok.manifest!,
    ).ok,
    false,
  );

  // Tampered manifest fails signature check.
  const tampered = verifySignedUpdateFeedV1({
    currentBuiltAt: "2026-12-19T09:00:00.000Z",
    currentVersion: "0.1.0",
    envelope: {
      ...validEnvelope,
      manifestJson: validEnvelope.manifestJson.replace("0.2.0", "9.9.9"),
    },
    expectedArch: "arm64",
    expectedPlatform: "darwin",
    publicKeyPem,
  });
  assert.equal(tampered.ok, false);
  assert.match(tampered.reason ?? "", /signature/i);

  // Downgrade fails even with valid signature.
  const downgrade = verifySignedUpdateFeedV1({
    currentBuiltAt: "2026-12-21T09:00:00.000Z",
    currentVersion: "0.3.0",
    envelope: validEnvelope,
    expectedArch: "arm64",
    expectedPlatform: "darwin",
    publicKeyPem,
  });
  assert.equal(downgrade.ok, false);
  assert.match(downgrade.reason ?? "", /downgrade/i);

  // Non-HTTPS remote URL rejected.
  const httpEnvelope = signManifest({
    ...validManifest,
    artifactUrl: "http://updates.teyrin.dev/beta/Teyrin-0.2.0-arm64.dmg",
  });
  const insecureArtifact = verifySignedUpdateFeedV1({
    currentBuiltAt: "2026-12-19T09:00:00.000Z",
    currentVersion: "0.1.0",
    envelope: httpEnvelope,
    expectedArch: "arm64",
    expectedPlatform: "darwin",
    publicKeyPem,
  });
  assert.equal(insecureArtifact.ok, false);
  assert.match(insecureArtifact.reason ?? "", /HTTPS/);

  // Injectable fetcher round-trip (HTTPS and rejected HTTP feed URL).
  const rejectedFeed = await fetchVerifiedUpdateManifestV1({
    currentBuiltAt: "2026-12-19T09:00:00.000Z",
    currentVersion: "0.1.0",
    expectedArch: "arm64",
    expectedPlatform: "darwin",
    feedUrl: "http://updates.teyrin.dev/manifest.json",
    publicKeyPem,
  });
  assert.equal(rejectedFeed.ok, false);

  const fetched = await fetchVerifiedUpdateManifestV1({
    currentBuiltAt: "2026-12-19T09:00:00.000Z",
    currentVersion: "0.1.0",
    expectedArch: "arm64",
    expectedPlatform: "darwin",
    feedUrl: "https://updates.teyrin.dev/manifest.json",
    fetcher: async () =>
      new Response(JSON.stringify(validEnvelope), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    publicKeyPem,
  });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.manifest?.commit, "deadbeef1234");
});

test("a build only offers feedback when it was given somewhere to send it", () => {
  const read = (feedbackUrl: unknown) =>
    parseFeedbackUrl(JSON.stringify({ feedbackUrl }));
  assert.equal(
    read("mailto:help@example.com?subject=Teyrin"),
    "mailto:help@example.com?subject=Teyrin",
  );
  assert.equal(read("https://example.com/help"), "https://example.com/help");
  for (const bad of [undefined, 7, "", "file:///etc/hosts", "http://x.test"]) {
    assert.equal(read(bad), undefined);
  }
  assert.equal(parseFeedbackUrl("not json"), undefined);
});
