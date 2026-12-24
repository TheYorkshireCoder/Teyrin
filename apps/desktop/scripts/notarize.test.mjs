import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import afterSign, { notarizeMacApp, notarizeMacDmgs } from "./notarize.mjs";

async function createFakeAppBundle() {
  const outDir = await mkdtemp(join(tmpdir(), "teyrin-notarize-test-"));
  const appPath = join(outDir, "Teyrin.app");
  await mkdir(join(appPath, "Contents", "MacOS"), { recursive: true });
  await writeFile(join(appPath, "Contents", "MacOS", "Teyrin"), "bin", "utf8");
  return { appPath, outDir };
}

function makeRecorder(failOnCommand) {
  const calls = [];
  const logs = [];
  const execFile = async (file, args, options) => {
    calls.push({ args, file, options });
    if (failOnCommand && args.includes(failOnCommand)) {
      const error = new Error(`Command failed: ${file} ${args.join(" ")}`);
      error.stderr = "Notarisation rejected";
      throw error;
    }
    return { stderr: "", stdout: "ok" };
  };
  const logger = {
    log: (msg) => logs.push(msg),
  };
  return { calls, execFile, logger, logs };
}

test("afterSign hook skips notarisation by default when TEYRIN_NOTARIZE is unset", async () => {
  const recorder = makeRecorder();
  const result = await notarizeMacApp(
    {
      appOutDir: "/tmp/unused",
      electronPlatformName: "darwin",
      packager: { appInfo: { productFilename: "Teyrin" } },
    },
    { env: {}, execFile: recorder.execFile, logger: recorder.logger },
  );

  assert.deepEqual(result, { notarized: false, reason: "opt-in-disabled" });
  assert.equal(recorder.calls.length, 0);
});

test("afterSign default export is a no-op when TEYRIN_NOTARIZE is not 1", async () => {
  const previous = process.env.TEYRIN_NOTARIZE;
  delete process.env.TEYRIN_NOTARIZE;
  try {
    await afterSign({
      appOutDir: "/tmp/unused",
      electronPlatformName: "darwin",
    });
  } finally {
    if (previous !== undefined) process.env.TEYRIN_NOTARIZE = previous;
  }
});

test("afterSign skips non-darwin builds even when TEYRIN_NOTARIZE=1", async () => {
  const recorder = makeRecorder();
  const result = await notarizeMacApp(
    {
      appOutDir: "/tmp/unused",
      electronPlatformName: "win32",
      packager: { appInfo: { productFilename: "Teyrin" } },
    },
    {
      env: { TEYRIN_NOTARIZE: "1" },
      execFile: recorder.execFile,
      logger: recorder.logger,
    },
  );

  assert.deepEqual(result, { notarized: false, reason: "non-darwin" });
  assert.equal(recorder.calls.length, 0);
});

test("fails closed with clear error when TEYRIN_NOTARIZE=1 and credentials are missing", async () => {
  const { outDir } = await createFakeAppBundle();
  const recorder = makeRecorder();
  try {
    await assert.rejects(
      notarizeMacApp(
        {
          appOutDir: outDir,
          electronPlatformName: "darwin",
          packager: { appInfo: { productFilename: "Teyrin" } },
        },
        {
          env: { TEYRIN_NOTARIZE: "1" },
          execFile: recorder.execFile,
          logger: recorder.logger,
        },
      ),
      /no Apple credentials were provided/u,
    );
    assert.equal(recorder.calls.length, 0);
  } finally {
    await rm(outDir, { force: true, recursive: true });
  }
});

test("fails closed when API key or Apple ID credentials are incomplete", async () => {
  const { outDir } = await createFakeAppBundle();
  const recorder = makeRecorder();
  try {
    await assert.rejects(
      notarizeMacApp(
        {
          appOutDir: outDir,
          electronPlatformName: "darwin",
        },
        {
          env: {
            APPLE_API_KEY: "/tmp/k.p8",
            APPLE_API_KEY_ID: "KEY123",
            TEYRIN_NOTARIZE: "1",
          },
          execFile: recorder.execFile,
          logger: recorder.logger,
        },
      ),
      /Missing: APPLE_API_ISSUER/u,
    );

    await assert.rejects(
      notarizeMacApp(
        {
          appOutDir: outDir,
          electronPlatformName: "darwin",
        },
        {
          env: {
            APPLE_ID: "dev@example.com",
            TEYRIN_NOTARIZE: "1",
          },
          execFile: recorder.execFile,
          logger: recorder.logger,
        },
      ),
      /Missing: APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID/u,
    );
    assert.equal(recorder.calls.length, 0);
  } finally {
    await rm(outDir, { force: true, recursive: true });
  }
});

test("notarises, staples, validates, assesses, and cleans up zip with APPLE_KEYCHAIN_PROFILE", async () => {
  const { appPath, outDir } = await createFakeAppBundle();
  const recorder = makeRecorder();
  let zipDirDuringRun = "";
  const execFile = async (file, args, options) => {
    if (file === "/usr/bin/ditto") {
      zipDirDuringRun = dirname(args[4]);
      assert.equal(existsSync(zipDirDuringRun), true);
    }
    return recorder.execFile(file, args, options);
  };

  try {
    const result = await notarizeMacApp(
      {
        appOutDir: outDir,
        electronPlatformName: "darwin",
        packager: { appInfo: { productFilename: "Teyrin" } },
      },
      {
        env: {
          APPLE_KEYCHAIN_PROFILE: "teyrin-prof",
          TEYRIN_NOTARIZE: "1",
        },
        execFile,
        logger: recorder.logger,
      },
    );

    assert.equal(result.notarized, true);
    assert.equal(result.mode, "keychain-profile");
    assert.equal(result.appPath, appPath);
    assert.equal(recorder.calls.length, 5);

    assert.equal(recorder.calls[0].file, "/usr/bin/ditto");
    assert.deepEqual(recorder.calls[0].args.slice(0, 4), [
      "-c",
      "-k",
      "--keepParent",
      appPath,
    ]);
    const zipPath = recorder.calls[0].args[4];
    assert.equal(zipPath.endsWith("Teyrin.zip"), true);

    assert.equal(recorder.calls[1].file, "/usr/bin/xcrun");
    assert.deepEqual(recorder.calls[1].args, [
      "notarytool",
      "submit",
      zipPath,
      "--keychain-profile",
      "teyrin-prof",
      "--wait",
    ]);

    assert.equal(recorder.calls[2].file, "/usr/bin/xcrun");
    assert.deepEqual(recorder.calls[2].args, ["stapler", "staple", appPath]);

    assert.equal(recorder.calls[3].file, "/usr/bin/xcrun");
    assert.deepEqual(recorder.calls[3].args, ["stapler", "validate", appPath]);

    assert.equal(recorder.calls[4].file, "/usr/sbin/spctl");
    assert.deepEqual(recorder.calls[4].args, [
      "--assess",
      "--type",
      "execute",
      "--verbose",
      appPath,
    ]);

    assert.equal(existsSync(zipDirDuringRun), false);
    assert.equal(
      recorder.logs.some((line) => line.includes("teyrin-prof")),
      false,
    );
  } finally {
    await rm(outDir, { force: true, recursive: true });
  }
});

test("supports App Store Connect API key credentials without logging secrets", async () => {
  const { outDir } = await createFakeAppBundle();
  const recorder = makeRecorder();
  try {
    const result = await notarizeMacApp(
      {
        appOutDir: outDir,
        electronPlatformName: "darwin",
        packager: { appInfo: { productFilename: "Teyrin" } },
      },
      {
        env: {
          APPLE_API_ISSUER: "iss-uuid-1",
          APPLE_API_KEY: "/tmp/key.p8",
          APPLE_API_KEY_ID: "KEYID99",
          TEYRIN_NOTARIZE: "1",
        },
        execFile: recorder.execFile,
        logger: recorder.logger,
      },
    );

    assert.equal(result.notarized, true);
    assert.equal(result.mode, "api-key");
    assert.deepEqual(recorder.calls[1].args.slice(0, 2), [
      "notarytool",
      "submit",
    ]);
    assert.deepEqual(recorder.calls[1].args.slice(3), [
      "--key",
      "/tmp/key.p8",
      "--key-id",
      "KEYID99",
      "--issuer",
      "iss-uuid-1",
      "--wait",
    ]);
    const joinedLogs = recorder.logs.join("\n");
    assert.equal(joinedLogs.includes("KEYID99"), false);
    assert.equal(joinedLogs.includes("iss-uuid-1"), false);
  } finally {
    await rm(outDir, { force: true, recursive: true });
  }
});

test("supports Apple ID credentials and cleans up temp zip + redacts secrets on failure", async () => {
  const { outDir } = await createFakeAppBundle();
  const recorder = makeRecorder("notarytool");
  let tempDirCreated = "";
  const execFile = async (file, args, options) => {
    if (file === "/usr/bin/ditto") {
      tempDirCreated = dirname(args[4]);
    }
    return recorder.execFile(file, args, options);
  };
  const secretPw = "secret-app-pw";

  try {
    await assert.rejects(
      notarizeMacApp(
        {
          appOutDir: outDir,
          electronPlatformName: "darwin",
          packager: { appInfo: { productFilename: "Teyrin" } },
        },
        {
          env: {
            APPLE_APP_SPECIFIC_PASSWORD: secretPw,
            APPLE_ID: "dev@example.com",
            APPLE_TEAM_ID: "TEAM1234",
            TEYRIN_NOTARIZE: "1",
          },
          execFile,
          logger: recorder.logger,
        },
      ),
      (err) => {
        assert.match(err.message, /xcrun notarytool/u);
        assert.match(err.message, /\[REDACTED\]/u);
        assert.equal(err.message.includes(secretPw), false);
        assert.equal(err.message.includes("dev@example.com"), false);
        assert.equal(
          String(err.cause?.message ?? "").includes(secretPw),
          false,
        );
        return true;
      },
    );
    assert.equal(Boolean(tempDirCreated), true);
    assert.equal(existsSync(tempDirCreated), false);
  } finally {
    await rm(outDir, { force: true, recursive: true });
  }
});

test("notarises only disk images, and only when asked", async () => {
  const built = {
    artifactPaths: ["/tmp/Teyrin.dmg", "/tmp/Teyrin.dmg.blockmap"],
  };
  const off = makeRecorder();
  assert.deepEqual(
    await notarizeMacDmgs(built, { env: {}, execFile: off.execFile }),
    [],
  );
  assert.equal(off.calls.length, 0);

  const env = { APPLE_KEYCHAIN_PROFILE: "teyrin-prof", TEYRIN_NOTARIZE: "1" };
  const on = makeRecorder();
  assert.deepEqual(
    await notarizeMacDmgs(built, {
      env,
      execFile: on.execFile,
      logger: on.logger,
    }),
    ["/tmp/Teyrin.dmg"],
  );
  assert.deepEqual(
    on.calls.map((call) => call.args.slice(0, 2).join(" ")),
    [
      "notarytool submit",
      "stapler staple",
      "stapler validate",
      "--assess --type",
    ],
  );
  assert.equal(on.logs.join("\n").includes("teyrin-prof"), false);
});

test("a refused disk image stops the build", async () => {
  const recorder = makeRecorder("notarytool");
  await assert.rejects(
    notarizeMacDmgs(
      { artifactPaths: ["/tmp/Teyrin.dmg"] },
      {
        env: { APPLE_KEYCHAIN_PROFILE: "teyrin-prof", TEYRIN_NOTARIZE: "1" },
        execFile: recorder.execFile,
        logger: recorder.logger,
      },
    ),
    /disk image submission/u,
  );
  assert.equal(recorder.calls.length, 1);
});
