#!/usr/bin/env node
/**
 * Builds the Android app for Google Play.
 *
 *   node scripts/release-android.mjs keys    makes the upload key, once
 *   node scripts/release-android.mjs build   tests, builds and signs the bundle
 *
 * The upload key proves to Google that a bundle came from us. Google holds the
 * key that signs what people install, and can replace a lost upload key. This
 * is separate from `android:deliver`, which puts test builds on the owner's
 * phone with a different key: Android won't install one over the other.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { argv, env, exit } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CANONICAL_APPLICATION_ID,
  detectAndroidSdk,
  detectJavaHome,
  parseGradleVersion,
} from "./deliver-android.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ANDROID = join(ROOT, "apps", "android");
const ALIAS = "teyrin-upload";
export const DEFAULT_KEY_FOLDER = join(homedir(), "teyrin-release-keys");
const KEY_FILE = "teyrin-play-upload.properties";
const STORE_FILE = "teyrin-play-upload.p12";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

/** Never replaces a key: Google would refuse every build after that. */
export async function makeUploadKey(folder, javaHome) {
  if (resolve(folder).startsWith(ROOT)) {
    throw new Error("Keep the key outside the repository.");
  }
  const store = join(folder, STORE_FILE);
  const settings = join(folder, KEY_FILE);
  if (existsSync(store) || existsSync(settings)) {
    throw new Error(`There is already an upload key in ${folder}.`);
  }
  await mkdir(folder, { mode: 0o700, recursive: true });
  const password = randomBytes(24).toString("base64url");
  // Written first and privately, so a key can never exist without its password.
  await writeFile(
    settings,
    `storeFile=${store}\nalias=${ALIAS}\npassword=${password}\n`,
    { flag: "wx", mode: 0o600 },
  );
  const made = run(
    join(javaHome, "bin", "keytool"),
    [
      "-genkeypair",
      ...["-keystore", store, "-storetype", "PKCS12", "-alias", ALIAS],
      ...["-keyalg", "RSA", "-keysize", "4096", "-validity", "10950"],
      ...["-dname", "CN=Teyrin upload key, O=FIELDRADAR LTD, C=GB"],
      // From the environment, so it is in no process list.
      ...["-storepass:env", "TEYRIN_KEY_PASSWORD"],
    ],
    { env: { ...env, TEYRIN_KEY_PASSWORD: password } },
  );
  if (made.status !== 0) {
    await unlink(settings);
    throw new Error(`The key was not made. ${made.stdout}${made.stderr}`);
  }
  run("chmod", ["600", store]);
  return { settings, store };
}

export async function buildBundle(settings, { javaHome, sdk, skipTests }) {
  const text = await readFile(settings, "utf8");
  const value = (name) =>
    new RegExp(`^${name}=(.+)$`, "mu").exec(text)?.[1]?.trim();
  const store = value("storeFile");
  const password = value("password");
  if (!store || !password) throw new Error(`${settings} is not complete.`);
  if (((await stat(settings)).mode & 0o077) !== 0) {
    throw new Error(`Other people on this computer can read ${settings}.`);
  }
  const tools = { ...env, ANDROID_HOME: sdk, JAVA_HOME: javaHome };
  const tasks = skipTests ? [] : ["testDebugUnitTest", "lintRelease"];
  const built = run(
    join(ANDROID, "gradlew"),
    // No saved configuration: it would hold the key's password.
    [
      "--no-configuration-cache",
      ...tasks,
      "bundleRelease",
      "--no-daemon",
      "--console=plain",
    ],
    {
      cwd: ANDROID,
      env: { ...tools, TEYRIN_PLAY_KEY_FILE: settings },
      stdio: "inherit",
    },
  );
  if (built.status !== 0) throw new Error("The build failed.");

  const bundle = join(
    ANDROID,
    "app/build/outputs/bundle/release/app-release.aab",
  );
  const fingerprint = (args) => {
    const shown = run(join(javaHome, "bin", "keytool"), args, {
      env: { ...tools, TEYRIN_KEY_PASSWORD: password },
    });
    return /SHA256: ([\dA-F:]{95})/u.exec(shown.stdout ?? "")?.[1];
  };
  const wanted = fingerprint([
    ...["-list", "-v", "-keystore", store],
    ...["-alias", ALIAS, "-storepass:env", "TEYRIN_KEY_PASSWORD"],
  ]);
  const actual = fingerprint(["-printcert", "-jarfile", bundle]);
  const verified = run(join(javaHome, "bin", "jarsigner"), ["-verify", bundle]);
  if (!wanted || wanted !== actual || !/jar verified/u.test(verified.stdout)) {
    throw new Error("The bundle is not signed with the upload key.");
  }

  const gradle = await readFile(join(ANDROID, "app/build.gradle.kts"), "utf8");
  if (!gradle.includes(`applicationId = "${CANONICAL_APPLICATION_ID}"`)) {
    throw new Error("The app's id has changed. Google Play never allows that.");
  }
  const { versionCode, versionName } = parseGradleVersion(gradle);
  const output = join(
    ANDROID,
    "app/build/outputs/play",
    `teyrin-${versionName}-${versionCode}.aab`,
  );
  await mkdir(dirname(output), { recursive: true });
  await copyFile(bundle, output);
  const sha256 = createHash("sha256")
    .update(await readFile(output))
    .digest("hex");
  return { certificate: actual, output, sha256, versionCode, versionName };
}

async function main() {
  const [command, ...rest] = argv.slice(2);
  const folderAt = rest.indexOf("--folder");
  const folder =
    folderAt === -1 ? DEFAULT_KEY_FOLDER : resolve(rest[folderAt + 1] ?? "");
  const javaHome = detectJavaHome();
  if (!javaHome) throw new Error("Java wasn't found.");
  if (command === "keys") {
    const { settings, store } = await makeUploadKey(folder, javaHome);
    console.log(`Upload key made:\n  ${store}\n  ${settings}`);
    console.log(
      "Back up both files somewhere private. Never send or post them.",
    );
    return;
  }
  if (command === "build") {
    const sdk = detectAndroidSdk();
    if (!sdk) throw new Error("The Android tools weren't found.");
    const settings = join(folder, KEY_FILE);
    if (!existsSync(settings)) {
      throw new Error("Make the key first: release-android.mjs keys");
    }
    const result = await buildBundle(settings, {
      javaHome,
      sdk,
      skipTests: rest.includes("--skip-tests"),
    });
    console.log(`\nReady for Google Play: ${result.output}`);
    console.log(`Version ${result.versionName} (${result.versionCode})`);
    console.log(`SHA-256 ${result.sha256}`);
    return;
  }
  throw new Error("Use: release-android.mjs keys | build");
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    exit(1);
  });
}
