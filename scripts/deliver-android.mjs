import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { argv, env, exit } from "node:process";
import { fileURLToPath } from "node:url";

export const CANONICAL_APPLICATION_ID = "com.teyrin.companion";
export const CANONICAL_APP_LABEL = "Teyrin";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GRADLE_FILE_PATH = join(
  REPO_ROOT,
  "apps",
  "android",
  "app",
  "build.gradle.kts",
);
const ANDROID_DIR_PATH = join(REPO_ROOT, "apps", "android");
const DEFAULT_DEBUG_APK_PATH = join(
  ANDROID_DIR_PATH,
  "app",
  "build",
  "outputs",
  "apk",
  "debug",
  "app-debug.apk",
);
const DEFAULT_PIN_PATH = join(homedir(), ".teyrin", "android-delivery.json");
const REQUIRED_ICON_RESOURCES = [
  "mipmap/ic_launcher",
  "drawable/ic_launcher_background",
  "drawable/ic_launcher_foreground",
  "drawable/ic_teyrin_monochrome",
];

/**
 * Parses `versionCode` and `versionName` from `apps/android/app/build.gradle.kts`.
 */
export function parseGradleVersion(gradleText) {
  const codeMatch = /^\s*versionCode\s*=\s*(\d+)\s*$/mu.exec(gradleText);
  const nameMatch = /^\s*versionName\s*=\s*"([^"]+)"\s*$/mu.exec(gradleText);
  if (!codeMatch || !nameMatch) {
    throw new Error(
      "Could not find versionCode and versionName in apps/android/app/build.gradle.kts.",
    );
  }
  const versionCode = Number.parseInt(codeMatch[1], 10);
  if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
    throw new Error(`Invalid versionCode in build.gradle.kts: ${codeMatch[1]}`);
  }
  const versionName = nameMatch[1].trim();
  if (!versionName) {
    throw new Error("Empty versionName in build.gradle.kts.");
  }
  return { versionCode, versionName };
}

/**
 * Increments `versionCode` above `Math.max(current, minExclusiveVersionCode)` and
 * bumps the patch version segment of `versionName` (e.g. `1.2.1` -> `1.2.2`, `1.2` -> `1.2.1`).
 */
export function bumpGradleVersion(gradleText, minExclusiveVersionCode = 0) {
  const current = parseGradleVersion(gradleText);
  const baseCode = Math.max(
    current.versionCode,
    Number.isFinite(minExclusiveVersionCode) ? minExclusiveVersionCode : 0,
  );
  const nextCode = baseCode + 1;

  const segments = current.versionName.split(".");
  let nextName;
  if (segments.length === 2 && /^\d+$/u.test(segments[1])) {
    nextName = `${segments[0]}.${segments[1]}.1`;
  } else if (
    segments.length >= 3 &&
    /^\d+$/u.test(segments[segments.length - 1])
  ) {
    const patch = Number.parseInt(segments[segments.length - 1], 10) + 1;
    nextName = [...segments.slice(0, -1), String(patch)].join(".");
  } else {
    nextName = `${current.versionName}.${nextCode}`;
  }

  const nextText = gradleText
    .replace(/^(\s*versionCode\s*=\s*)\d+(\s*)$/mu, `$1${String(nextCode)}$2`)
    .replace(/^(\s*versionName\s*=\s*)"[^"]+"(\s*)$/mu, `$1"${nextName}"$2`);

  return {
    nextText,
    versionCode: nextCode,
    versionName: nextName,
  };
}

/**
 * Extracts package id, versionCode, versionName, and label from `aapt2 dump badging`.
 */
export function parseAapt2Badging(output) {
  const pkgMatch =
    /package:\s+name='([^']+)'\s+versionCode='(\d+)'\s+versionName='([^']*)'/u.exec(
      output,
    );
  if (!pkgMatch) {
    throw new Error(
      "Could not parse package metadata from aapt2 dump badging.",
    );
  }
  const labelMatch =
    /application:\s+label='([^']*)'/u.exec(output) ??
    /application-label:'([^']*)'/u.exec(output);
  return {
    applicationId: pkgMatch[1],
    versionCode: Number.parseInt(pkgMatch[2], 10),
    versionName: pkgMatch[3],
    label: labelMatch ? labelMatch[1] : "",
  };
}

/**
 * Extracts and normalises Signer #1 SHA-256 certificate fingerprint from `apksigner verify`.
 */
export function parseApksignerCertSha256(output) {
  const match = /Signer #1 certificate SHA-256 digest:\s*([0-9a-fA-F:]+)/u.exec(
    output,
  );
  if (!match) {
    throw new Error(
      "Could not parse Signer #1 certificate SHA-256 digest from apksigner output.",
    );
  }
  const normalized = match[1].replaceAll(":", "").toLowerCase();
  if (!/^[0-9a-f]{64}$/u.test(normalized)) {
    throw new Error(`Invalid certificate SHA-256 digest: ${match[1]}`);
  }
  return normalized;
}

/**
 * Verifies that required adaptive and legacy Teyrin launcher icon entries exist in `aapt2 dump resources`.
 */
export function hasRequiredTeyrinIcons(aapt2ResourcesOutput) {
  const missing = REQUIRED_ICON_RESOURCES.filter(
    (resourceName) => !aapt2ResourcesOutput.includes(resourceName),
  );
  return {
    missing,
    ok: missing.length === 0,
  };
}

/**
 * Enforces the in-place Android upgrade contract (fails closed on package ID, signing cert, version bump, or missing icon).
 */
export function verifyApkUpgradeContract({
  allowSameVersion = false,
  badging,
  certSha256,
  pin = {},
  resourcesOutput,
}) {
  if (badging.applicationId !== CANONICAL_APPLICATION_ID) {
    throw new Error(
      `Refusing delivery: APK package ID is "${badging.applicationId}", expected "${CANONICAL_APPLICATION_ID}". Never ship preview builds to the owner upgrade channel.`,
    );
  }
  if (badging.label !== CANONICAL_APP_LABEL) {
    throw new Error(
      `Refusing delivery: APK launcher label is "${badging.label}", expected "${CANONICAL_APP_LABEL}".`,
    );
  }
  if (pin.expectedCertSha256) {
    const expected = pin.expectedCertSha256.replaceAll(":", "").toLowerCase();
    if (certSha256 !== expected) {
      throw new Error(
        `Refusing delivery: APK signing certificate SHA-256 (${certSha256}) does not match pinned key (${expected}). Updating with a mismatched key would force uninstall & re-pairing. Pass --reset-pin only if changing keys intentionally.`,
      );
    }
  }
  if (
    !allowSameVersion &&
    typeof pin.lastDeliveredVersionCode === "number" &&
    badging.versionCode <= pin.lastDeliveredVersionCode
  ) {
    throw new Error(
      `Refusing delivery: APK versionCode (${badging.versionCode}) is not higher than last delivered versionCode (${pin.lastDeliveredVersionCode}).`,
    );
  }
  const icons = hasRequiredTeyrinIcons(resourcesOutput);
  if (!icons.ok) {
    throw new Error(
      `Refusing delivery: APK is missing Teyrin launcher icon resource(s): ${icons.missing.join(", ")}.`,
    );
  }
  return {
    applicationId: badging.applicationId,
    certSha256,
    label: badging.label,
    versionCode: badging.versionCode,
    versionName: badging.versionName,
  };
}

export function detectAndroidSdk() {
  const candidates = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    join(homedir(), "Library", "Android", "sdk"),
    "/opt/homebrew/share/android-commandlinetools",
    "/usr/local/share/android-commandlinetools",
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Android", "Sdk") : undefined,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "Android SDK not found. Set ANDROID_HOME or install android-commandlinetools.",
  );
}

export function detectJavaHome() {
  const candidates = [
    env.JAVA_HOME,
    "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
    "/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home",
  ].filter(Boolean);
  for (const candidate of candidates) {
    const javaBin = join(
      candidate,
      "bin",
      platform() === "win32" ? "java.exe" : "java",
    );
    if (existsSync(javaBin)) {
      return candidate;
    }
  }
  return env.JAVA_HOME;
}

function findLatestBuildTool(sdkRoot, toolBaseName) {
  const buildToolsDir = join(sdkRoot, "build-tools");
  if (!existsSync(buildToolsDir)) {
    throw new Error(`Android build-tools directory missing under ${sdkRoot}.`);
  }
  const versions = readdirSync(buildToolsDir)
    .filter((entry) => !entry.startsWith("."))
    .sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }),
    );
  const exeNames =
    platform() === "win32"
      ? [`${toolBaseName}.bat`, `${toolBaseName}.exe`, toolBaseName]
      : [toolBaseName];
  for (const version of versions) {
    for (const exe of exeNames) {
      const candidate = join(buildToolsDir, version, exe);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  throw new Error(
    `Could not find ${toolBaseName} under ${buildToolsDir}. Check Android build-tools installation.`,
  );
}

function runTool(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: options.env ?? env,
    shell: options.shell ?? false,
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    throw result.error;
  }
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${result.status})${options.inherit ? "" : `:\n${combined.trim()}`}`,
    );
  }
  return combined;
}

function resolveTailscaleBinary() {
  const probe = spawnSync("which", ["tailscale"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim()) {
    return probe.stdout.trim();
  }
  const macAppBin = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  if (existsSync(macAppBin)) {
    return macAppBin;
  }
  throw new Error("Tailscale CLI not found.");
}

async function loadPinFile(pinPath) {
  try {
    const raw = await readFile(pinPath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

async function savePinFile(pinPath, data) {
  await mkdir(dirname(pinPath), { mode: 0o700, recursive: true });
  await writeFile(pinPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await chmod(dirname(pinPath), 0o700);
    await chmod(pinPath, 0o600);
  } catch {
    // Ignore permission errors on Windows filesystems.
  }
}

function parseCliArgs(args) {
  const opts = {
    adb: false,
    allowSameVersion: false,
    checkOnly: false,
    device: undefined,
    noBump: false,
    resetPin: false,
    skipChecks: false,
    target: undefined,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") continue;
    if (arg === "--check-only") opts.checkOnly = true;
    else if (arg === "--adb") opts.adb = true;
    else if (arg === "--skip-checks") opts.skipChecks = true;
    else if (arg === "--no-bump") opts.noBump = true;
    else if (arg === "--allow-same-version") opts.allowSameVersion = true;
    else if (arg === "--reset-pin") opts.resetPin = true;
    else if (arg === "--target") {
      opts.target = args[i + 1];
      if (!opts.target)
        throw new Error("--target requires a Tailscale peer name.");
      i += 1;
    } else if (arg === "--device") {
      opts.device = args[i + 1];
      if (!opts.device) throw new Error("--device requires an ADB serial.");
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(argv.slice(2));
  const sdkRoot = detectAndroidSdk();
  const javaHome = detectJavaHome();
  const childEnv = {
    ...env,
    ANDROID_HOME: sdkRoot,
    ANDROID_SDK_ROOT: sdkRoot,
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
  };
  const pin = await loadPinFile(DEFAULT_PIN_PATH);

  if (!opts.checkOnly) {
    const gradleText = await readFile(GRADLE_FILE_PATH, "utf8");
    const current = parseGradleVersion(gradleText);
    const minKnownCode =
      typeof pin.lastDeliveredVersionCode === "number"
        ? pin.lastDeliveredVersionCode
        : 0;
    if (
      !opts.allowSameVersion &&
      !opts.noBump &&
      current.versionCode <= minKnownCode
    ) {
      const bumped = bumpGradleVersion(gradleText, minKnownCode);
      await writeFile(GRADLE_FILE_PATH, bumped.nextText, "utf8");
      console.log(
        `Auto-bumped Android version: ${current.versionName} (${current.versionCode}) -> ${bumped.versionName} (${bumped.versionCode})`,
      );
    }

    const gradlew = join(
      ANDROID_DIR_PATH,
      platform() === "win32" ? "gradlew.bat" : "gradlew",
    );
    const gradleTasks = opts.skipChecks
      ? ["assembleDebug", "--no-daemon"]
      : ["testDebugUnitTest", "lintDebug", "assembleDebug", "--no-daemon"];
    runTool(gradlew, gradleTasks, {
      cwd: ANDROID_DIR_PATH,
      env: childEnv,
      inherit: true,
      shell: platform() === "win32",
    });
  }

  if (!existsSync(DEFAULT_DEBUG_APK_PATH)) {
    throw new Error(`APK not found at ${DEFAULT_DEBUG_APK_PATH}`);
  }

  const apksigner = findLatestBuildTool(sdkRoot, "apksigner");
  const aapt2 = findLatestBuildTool(sdkRoot, "aapt2");
  const signerOut = runTool(
    apksigner,
    ["verify", "--verbose", "--print-certs", DEFAULT_DEBUG_APK_PATH],
    { env: childEnv, shell: platform() === "win32" },
  );
  const badgingOut = runTool(
    aapt2,
    ["dump", "badging", DEFAULT_DEBUG_APK_PATH],
    {
      env: childEnv,
    },
  );
  const resourcesOut = runTool(
    aapt2,
    ["dump", "resources", DEFAULT_DEBUG_APK_PATH],
    { env: childEnv },
  );

  const effectivePin = opts.resetPin
    ? { ...pin, expectedCertSha256: undefined }
    : pin;
  const verified = verifyApkUpgradeContract({
    allowSameVersion: opts.allowSameVersion,
    badging: parseAapt2Badging(badgingOut),
    certSha256: parseApksignerCertSha256(signerOut),
    pin: effectivePin,
    resourcesOutput: resourcesOut,
  });

  const apkBytes = await readFile(DEFAULT_DEBUG_APK_PATH);
  const apkSha256 = createHash("sha256").update(apkBytes).digest("hex");

  console.log(
    `Verified Android APK: ${verified.label} (${verified.applicationId}) v${verified.versionName} (${verified.versionCode}), cert SHA-256 ${verified.certSha256.slice(0, 12)}..., icons OK.`,
  );

  if (opts.checkOnly) {
    return;
  }

  const fileName = `Teyrin-${verified.versionName}.apk`;
  if (opts.adb) {
    const adb = join(
      sdkRoot,
      "platform-tools",
      platform() === "win32" ? "adb.exe" : "adb",
    );
    const adbArgs = opts.device
      ? ["-s", opts.device, "install", "-r", DEFAULT_DEBUG_APK_PATH]
      : ["install", "-r", DEFAULT_DEBUG_APK_PATH];
    runTool(adb, adbArgs, { env: childEnv, inherit: true });
  } else {
    const targetPeer =
      opts.target ?? pin.defaultTailscaleTarget ?? "pixel-11-pro-xl";
    const tailscaleBin = resolveTailscaleBinary();
    runTool(
      tailscaleBin,
      [
        "file",
        "cp",
        "--verbose",
        "--name",
        fileName,
        DEFAULT_DEBUG_APK_PATH,
        `${targetPeer}:`,
      ],
      { env: childEnv, inherit: true },
    );
  }

  await savePinFile(DEFAULT_PIN_PATH, {
    applicationId: CANONICAL_APPLICATION_ID,
    defaultTailscaleTarget:
      opts.target ?? pin.defaultTailscaleTarget ?? "pixel-11-pro-xl",
    expectedCertSha256: verified.certSha256,
    lastApkSha256: apkSha256,
    lastDeliveredAt: new Date().toISOString(),
    lastDeliveredVersionCode: verified.versionCode,
    lastDeliveredVersionName: verified.versionName,
  });
  console.log(
    `Delivered ${fileName} (versionCode=${verified.versionCode}) and updated delivery pin.`,
  );
}

const isEntrypoint =
  argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    exit(1);
  });
}
