import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID, verify } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

/**
 * One-click updates from the owner's own build folder (Settings → About).
 * Released copies use the signed feed instead; see app-release-channel.ts.
 *
 * Teyrin is built on the owner's Mac, so an "update" is a newer signed
 * Teyrin.app in their release folder. Teyrin installs it only when it carries
 * the same bundle identifier and the same Apple developer team as the copy
 * that is running, so macOS keeps Accessibility and Screen Recording
 * permissions, and nothing else can be slipped in as an update. The new copy
 * is staged and re-checked next to the installed app, and a small helper swaps
 * it in after Teyrin quits, keeping the previous copy to fall back on.
 */

export const TEYRIN_BUNDLE_ID = "com.teyrin.desktop";
export const BUILD_STAMP_FILE = join("dist", "main", "build-info.json");

export interface BuildStampV1 {
  readonly schemaVersion: 1;
  readonly builtAt: string;
  readonly commit: string;
  readonly branch?: string;
  readonly dirty: boolean;
}

export interface CodeSignatureV1 {
  readonly valid: boolean;
  readonly identifier?: string;
  readonly teamId?: string;
  readonly problem?: string;
}

export type AppUpdateStateV1 =
  | "unsupported"
  | "blocked"
  | "no_folder"
  | "no_build"
  | "up_to_date"
  | "available";

export interface AppUpdateBuildViewV1 {
  readonly builtAt?: string;
  readonly commit?: string;
  readonly branch?: string;
  readonly dirty?: boolean;
  /** Known for released versions. */
  readonly version?: string;
}

export interface AppUpdateStatusV1 {
  readonly schemaVersion: 1;
  readonly state: AppUpdateStateV1;
  readonly message: string;
  readonly current?: AppUpdateBuildViewV1;
  readonly candidate?: AppUpdateBuildViewV1;
  readonly folder?: string;
  readonly folderChosen: boolean;
  /** The owner downloads and installs it: Linux packages and Windows. */
  readonly byHand?: true;
  /** Where updates come from; the owner's builds folder unless stated. */
  readonly source?: "release" | "store";
}

export interface AppUpdatePlanV1 {
  readonly currentApp: string;
  readonly candidateApp: string;
  readonly candidateStamp: BuildStampV1;
  readonly teamId: string;
}

export interface AppUpdateSettingsV1 {
  readonly schemaVersion: 1;
  readonly folder?: string;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunCommand = (
  file: string,
  args: readonly string[],
) => Promise<CommandResult>;

export interface AppUpdateEnvironment {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly currentStamp?: BuildStampV1;
  readonly home: string;
  readonly settingsPath: string;
  readonly readSignature?: (
    appBundle: string,
    expectedTeamId?: string,
  ) => Promise<CodeSignatureV1>;
  readonly readStamp?: (appBundle: string) => BuildStampV1 | undefined;
}

function hasControlChars(value: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejects NUL, CR, LF, and ASCII control chars in bundle/folder paths
  return /[\u0000-\u001f\u007f]/u.test(value);
}

const COMMIT_PATTERN = /^(?:[0-9a-f]{7,40}|unknown)$/;
const BRANCH_PATTERN = /^[\w./-]{1,200}$/;

export function parseBuildStamp(raw: string): BuildStampV1 | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) return undefined;
  if (
    typeof record.builtAt !== "string" ||
    !Number.isFinite(Date.parse(record.builtAt))
  ) {
    return undefined;
  }
  if (
    typeof record.commit !== "string" ||
    !COMMIT_PATTERN.test(record.commit)
  ) {
    return undefined;
  }
  if (
    record.branch !== undefined &&
    (typeof record.branch !== "string" || !BRANCH_PATTERN.test(record.branch))
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    builtAt: record.builtAt,
    commit: record.commit,
    ...(typeof record.branch === "string" ? { branch: record.branch } : {}),
    dirty: record.dirty === true,
  };
}

/** Reads the stamp from a packaged app (inside app.asar under Electron) or an unpacked one. */
/** Fixed when Teyrin is built, so no page or chat can change it. */
export function parseFeedbackUrl(raw: string): string | undefined {
  try {
    const value = (JSON.parse(raw) as Record<string, unknown>)["feedbackUrl"];
    if (typeof value !== "string") return undefined;
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "mailto:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function readBuildStampFromBundle(
  appBundle: string,
): BuildStampV1 | undefined {
  if (hasControlChars(appBundle)) return undefined;
  const resources = join(appBundle, "Contents", "Resources");
  for (const container of ["app.asar", "app"]) {
    try {
      const stamp = parseBuildStamp(
        readFileSync(join(resources, container, BUILD_STAMP_FILE), "utf8"),
      );
      if (stamp) return stamp;
    } catch {
      // Try the next layout.
    }
  }
  return undefined;
}

export function appBundleFromExecPath(execPath: string): string | undefined {
  if (hasControlChars(execPath)) return undefined;
  const marker = ".app/Contents/MacOS/";
  const normalized = execPath.replace(/\\/gu, "/");
  const index = normalized.lastIndexOf(marker);
  return index < 0 ? undefined : execPath.slice(0, index + ".app".length);
}

export function parseCodesignDetails(output: string): {
  readonly identifier?: string;
  readonly teamId?: string;
} {
  let identifier: string | undefined;
  let teamId: string | undefined;
  for (const line of output.split(/\r?\n/u)) {
    const match = /^(Identifier|TeamIdentifier)=([^\r\n]+)$/u.exec(line);
    if (!match) continue;
    const value = match[2]!.trim();
    if (match[1] === "Identifier") {
      identifier = value || undefined;
    } else if (value === "not set" || !/^[A-Z0-9]{10}$/u.test(value)) {
      // Clear any earlier spoofed value when codesign reports no team id.
      teamId = undefined;
    } else {
      teamId = value;
    }
  }
  return {
    ...(identifier ? { identifier } : {}),
    ...(teamId ? { teamId } : {}),
  };
}

export const runCommand: RunCommand = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { maxBuffer: 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : error
              ? 1
              : 0;
        resolve({ code, stderr: String(stderr), stdout: String(stdout) });
      },
    );
  });

export async function readCodeSignature(
  appBundle: string,
  run: RunCommand = runCommand,
  expectedTeamId?: string,
): Promise<CodeSignatureV1> {
  if (hasControlChars(appBundle)) {
    return {
      valid: false,
      problem: "The app bundle path contains invalid characters.",
    };
  }
  if (expectedTeamId !== undefined && !/^[A-Z0-9]{10}$/u.test(expectedTeamId)) {
    return {
      valid: false,
      problem: "The expected Apple developer team identifier is invalid.",
    };
  }
  const verify = await run("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    appBundle,
  ]);
  const details = await run("/usr/bin/codesign", [
    "-dv",
    "--verbose=2",
    appBundle,
  ]);
  const parsed = parseCodesignDetails(details.stderr + "\n" + details.stdout);
  let valid = verify.code === 0 && details.code === 0;
  let failureOutput = verify.stderr || details.stderr;
  const pinnedTeamId = expectedTeamId ?? parsed.teamId;
  if (
    valid &&
    pinnedTeamId &&
    parsed.identifier === TEYRIN_BUNDLE_ID &&
    /^[A-Z0-9]{10}$/u.test(pinnedTeamId)
  ) {
    const requirement = `anchor apple generic and identifier "${TEYRIN_BUNDLE_ID}" and certificate leaf[subject.OU] = "${pinnedTeamId}"`;
    const anchored = await run("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      "-R",
      `=${requirement}`,
      appBundle,
    ]);
    if (anchored.code !== 0) {
      valid = false;
      failureOutput = anchored.stderr || anchored.stdout || failureOutput;
    }
  }
  const problem = valid
    ? undefined
    : failureOutput.trim().split(/\r?\n/)[0]?.slice(0, 200) ||
      "The code signature could not be checked.";
  return { valid, ...parsed, ...(problem ? { problem } : {}) };
}

function isRealDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Teyrin.app bundles in a release folder, in electron-builder's usual layouts. */
export function findUpdateBundles(folder: string): string[] {
  if (!isAbsolute(folder) || hasControlChars(folder)) return [];
  if (folder.endsWith(".app")) return isRealDirectory(folder) ? [folder] : [];
  const found: string[] = [];
  for (const sub of ["", "mac-arm64", "mac", "mac-universal", "mac-x64"]) {
    const bundle = join(folder, sub, "Teyrin.app");
    if (!hasControlChars(bundle) && isRealDirectory(bundle)) found.push(bundle);
  }
  return found;
}

/** Release folders of Teyrin checkouts in the usual development folders. */
export function defaultUpdateFolders(home: string): string[] {
  const roots = [
    "Developer",
    "Projects",
    "Code",
    "code",
    "src",
    "dev",
    "GitHub",
  ];
  const found: string[] = [];
  for (const root of roots) {
    const rootPath = join(home, root);
    let names: string[];
    try {
      names = readdirSync(rootPath).slice(0, 300);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const release = join(rootPath, name, "apps", "desktop", "release");
      if (
        existsSync(join(rootPath, name, "apps", "desktop", "package.json")) &&
        isRealDirectory(release)
      ) {
        found.push(release);
        if (found.length >= 10) return found;
      }
    }
  }
  return found;
}

export function isNewerBuild(
  candidate: BuildStampV1,
  current: BuildStampV1 | undefined,
): boolean {
  if (!current) return true;
  if (
    candidate.commit === current.commit &&
    candidate.builtAt === current.builtAt
  ) {
    return false;
  }
  return Date.parse(candidate.builtAt) > Date.parse(current.builtAt);
}

export function loadAppUpdateSettings(path: string): AppUpdateSettingsV1 {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      value.schemaVersion === 1 &&
      typeof value.folder === "string" &&
      isAbsolute(value.folder) &&
      !hasControlChars(value.folder) &&
      value.folder.length <= 4096
    ) {
      return { folder: value.folder, schemaVersion: 1 };
    }
  } catch {
    // No settings yet.
  }
  return { schemaVersion: 1 };
}

export function saveAppUpdateSettings(
  path: string,
  settings: AppUpdateSettingsV1,
): void {
  if (
    settings.folder !== undefined &&
    (!isAbsolute(settings.folder) || hasControlChars(settings.folder))
  ) {
    throw new TypeError("The update folder must be an absolute path.");
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n", {
    mode: 0o600,
  });
}

function view(
  stamp: BuildStampV1 | undefined,
): AppUpdateBuildViewV1 | undefined {
  if (!stamp) return undefined;
  return {
    builtAt: stamp.builtAt,
    commit: stamp.commit,
    ...(stamp.branch ? { branch: stamp.branch } : {}),
    dirty: stamp.dirty,
  };
}

function samePath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return left === right;
  }
}

export async function checkForAppUpdate(env: AppUpdateEnvironment): Promise<{
  readonly status: AppUpdateStatusV1;
  readonly plan?: AppUpdatePlanV1;
}> {
  const settings = loadAppUpdateSettings(env.settingsPath);
  const folderChosen = settings.folder !== undefined;
  const current = view(env.currentStamp);
  const base = {
    schemaVersion: 1 as const,
    folderChosen,
    ...(current ? { current } : {}),
  };
  if (env.platform !== "darwin") {
    return {
      status: {
        ...base,
        message:
          "One-click updates from a build folder are macOS only for now. On Windows and Linux, install the new version over this one.",
        state: "unsupported",
      },
    };
  }
  const currentApp = env.isPackaged
    ? appBundleFromExecPath(env.execPath)
    : undefined;
  if (!currentApp) {
    return {
      status: {
        ...base,
        message:
          "This copy of Teyrin is running from source. Updates install over the Teyrin app in Applications.",
        state: "unsupported",
      },
    };
  }
  const readSignature =
    env.readSignature ??
    ((bundle, expectedTeamId) =>
      readCodeSignature(bundle, runCommand, expectedTeamId));
  const readStamp = env.readStamp ?? readBuildStampFromBundle;

  const folder = settings.folder ?? defaultUpdateFolders(env.home)[0];
  if (!folder) {
    return {
      status: {
        ...base,
        message:
          "This copy doesn't look for updates by itself. To update it, download a newer Teyrin and put it in place of this one.",
        state: "no_folder",
      },
    };
  }
  const withFolder = { ...base, folder };
  const bundles = findUpdateBundles(folder).filter(
    (bundle) => !hasControlChars(bundle) && !samePath(bundle, currentApp),
  );
  if (bundles.length === 0) {
    return {
      status: {
        ...withFolder,
        message:
          "No Teyrin build in this folder yet. Build one with corepack pnpm --filter @teyrin/desktop pack:mac.",
        state: "no_build",
      },
    };
  }
  const installed = await readSignature(currentApp);
  if (!installed.valid || !installed.teamId) {
    return {
      status: {
        ...withFolder,
        message:
          "The installed Teyrin isn't signed with your developer certificate, so Teyrin can't confirm an update came from you. Install this build by hand once; later builds signed the same way update from here.",
        state: "blocked",
      },
    };
  }
  // Verify every offered bundle's signature BEFORE opening app.asar to read build-info.json.
  let newest: { bundle: string; stamp: BuildStampV1 } | undefined;
  let unstamped = 0;
  let blockedProblem: string | undefined;
  for (const bundle of bundles) {
    const offered = await readSignature(bundle, installed.teamId);
    const problem = !offered.valid
      ? `The new build's signature doesn't check out (${offered.problem ?? "invalid"}).`
      : offered.identifier !== TEYRIN_BUNDLE_ID
        ? "The new build isn't Teyrin (its bundle identifier is different)."
        : offered.teamId !== installed.teamId
          ? "The new build is signed by a different developer than the installed Teyrin, so it won't be installed. Sign it with the same certificate."
          : undefined;
    if (problem) {
      blockedProblem ??= problem;
      continue;
    }
    const stamp = readStamp(bundle);
    if (!stamp) {
      unstamped += 1;
      continue;
    }
    if (
      !newest ||
      Date.parse(stamp.builtAt) > Date.parse(newest.stamp.builtAt)
    ) {
      newest = { bundle, stamp };
    }
  }
  if (!newest) {
    if (unstamped === 0 && blockedProblem) {
      return {
        status: { ...withFolder, message: blockedProblem, state: "blocked" },
      };
    }
    return {
      status: {
        ...withFolder,
        message:
          unstamped > 0
            ? "The build in this folder was made before Teyrin could update itself. Build it again to install it from here."
            : "No Teyrin build in this folder yet. Build one with corepack pnpm --filter @teyrin/desktop pack:mac.",
        state: "no_build",
      },
    };
  }
  const candidate = view(newest.stamp)!;
  if (!isNewerBuild(newest.stamp, env.currentStamp)) {
    return {
      status: {
        ...withFolder,
        candidate,
        message: "You have the latest build.",
        state: "up_to_date",
      },
    };
  }
  return {
    plan: {
      candidateApp: newest.bundle,
      candidateStamp: newest.stamp,
      currentApp,
      teamId: installed.teamId,
    },
    status: {
      ...withFolder,
      candidate,
      message: "A newer build is ready to install.",
      state: "available",
    },
  };
}

/**
 * Waits for Teyrin to quit, keeps the old copy, moves the new one in and
 * reopens it. Paths arrive as arguments, never spliced into the script.
 */
export const APP_UPDATE_SWAP_SCRIPT = `#!/bin/sh
pid="$1"; current="$2"; staged="$3"; backup="$4"; relaunch="$5"; log="$6"
mkdir -p "$(dirname "$log")" 2>/dev/null
exec >>"$log" 2>&1
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) update: waiting for Teyrin to quit"
i=0
while kill -0 "$pid" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 600 ]; then
    echo "update: Teyrin did not quit; the installed copy is unchanged"
    rm -rf "$staged"
    exit 1
  fi
  sleep 0.1
done
mkdir -p "$(dirname "$backup")"
rm -rf "$backup"
if ! mv "$current" "$backup"; then
  echo "update: could not move the installed copy aside; nothing changed"
  rm -rf "$staged"
  [ "$relaunch" = 1 ] && open "$current"
  exit 1
fi
if ! mv "$staged" "$current"; then
  echo "update: could not move the new copy in; restoring the previous one"
  mv "$backup" "$current"
  [ "$relaunch" = 1 ] && open "$current"
  exit 1
fi
echo "update: installed"
[ "$relaunch" = 1 ] && open "$current"
exit 0
`;

export interface InstallEnvironment {
  readonly userData: string;
  readonly pid: number;
  readonly relaunch: boolean;
  readonly run?: RunCommand;
  readonly readSignature?: (
    appBundle: string,
    expectedTeamId?: string,
  ) => Promise<CodeSignatureV1>;
  readonly readStamp?: (appBundle: string) => BuildStampV1 | undefined;
  readonly startHelper?: (scriptPath: string, args: readonly string[]) => void;
}

export interface ScheduledInstallV1 {
  readonly stagedApp: string;
  readonly backupApp: string;
  readonly logPath: string;
}

/**
 * Copies the new build next to the installed app, re-checks the copy (so a
 * change to the release folder after the check can't be installed), then
 * starts the helper that swaps it in once Teyrin has quit.
 */
export async function stageAppUpdate(
  plan: AppUpdatePlanV1,
  env: InstallEnvironment,
): Promise<ScheduledInstallV1> {
  if (
    hasControlChars(plan.currentApp) ||
    hasControlChars(plan.candidateApp) ||
    !isAbsolute(plan.currentApp) ||
    !isAbsolute(plan.candidateApp)
  ) {
    throw new Error("The app bundle path is invalid.");
  }
  const run = env.run ?? runCommand;
  const readSignature =
    env.readSignature ??
    ((bundle: string, expectedTeamId?: string) =>
      readCodeSignature(bundle, run, expectedTeamId));
  const readStamp = env.readStamp ?? readBuildStampFromBundle;
  const stagedApp = join(
    dirname(plan.currentApp),
    `.Teyrin-update-${randomUUID().slice(0, 8)}.app`,
  );
  const copied = await run("/usr/bin/ditto", [plan.candidateApp, stagedApp]);
  // Electron reads app.asar as a folder, so removal goes through rm(1).
  const discardStaged = () => run("/bin/rm", ["-rf", stagedApp]);
  if (copied.code !== 0) {
    await discardStaged();
    throw new Error(
      `Couldn't copy the new build next to the installed app${
        copied.stderr.trim() ? `: ${copied.stderr.trim().slice(0, 200)}` : "."
      }`,
    );
  }
  try {
    const signature = await readSignature(stagedApp, plan.teamId);
    if (
      !signature.valid ||
      signature.identifier !== TEYRIN_BUNDLE_ID ||
      signature.teamId !== plan.teamId
    ) {
      throw new Error(
        "The copied build didn't pass the signature check, so it wasn't installed.",
      );
    }
    const stamp = readStamp(stagedApp);
    if (
      !stamp ||
      stamp.commit !== plan.candidateStamp.commit ||
      stamp.builtAt !== plan.candidateStamp.builtAt
    ) {
      throw new Error(
        "The build changed while it was being copied. Check for updates again.",
      );
    }
  } catch (error) {
    await discardStaged();
    throw error;
  }
  const backupApp = join(env.userData, "previous-version", "Teyrin.app");
  const logPath = join(env.userData, "logs", "app-update.log");
  const scriptPath = join(env.userData, "app-update-swap.sh");
  mkdirSync(env.userData, { recursive: true });
  writeFileSync(scriptPath, APP_UPDATE_SWAP_SCRIPT, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  const args = [
    String(env.pid),
    plan.currentApp,
    stagedApp,
    backupApp,
    env.relaunch ? "1" : "0",
    logPath,
  ];
  (env.startHelper ?? startDetachedHelper)(scriptPath, args);
  return { backupApp, logPath, stagedApp };
}

function startDetachedHelper(
  scriptPath: string,
  args: readonly string[],
): void {
  const child = spawn("/bin/sh", [scriptPath, ...args], {
    detached: true,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    stdio: "ignore",
  });
  child.unref();
}

/* ------------------------------------------------------------------------- */
/* Signed HTTPS update-feed verification (fail-closed, Ed25519 + SHA-256)    */
/* ------------------------------------------------------------------------- */

export interface SignedUpdateManifestV1 {
  readonly schemaVersion: 1;
  readonly channel: "beta" | "stable";
  readonly version: string;
  readonly builtAt: string;
  readonly commit: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly artifactUrl: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
  readonly minPreviousVersion?: string;
}

export interface SignedUpdateEnvelopeV1 {
  readonly manifestJson: string;
  readonly signatureBase64: string;
  readonly keyId: string;
}

export interface VerifySignedUpdateResultV1 {
  readonly ok: boolean;
  readonly reason?: string;
  readonly manifest?: SignedUpdateManifestV1;
}

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function compareSemver(a: string, b: string): number | null {
  const ma = SEMVER_PATTERN.exec(a);
  const mb = SEMVER_PATTERN.exec(b);
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const preA = ma[4];
  const preB = mb[4];
  if (preA === preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  return preA > preB ? 1 : -1;
}

function isAllowedUpdateUrl(
  rawUrl: string,
  allowLoopbackHttp: boolean,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol === "https:") {
    return host.length > 0 && host !== "169.254.169.254";
  }
  if (allowLoopbackHttp && parsed.protocol === "http:" && isLoopback) {
    return true;
  }
  return false;
}

function parseSignedUpdateManifest(
  rawJson: string,
): SignedUpdateManifestV1 | null {
  let value: unknown;
  try {
    value = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  if (rec.schemaVersion !== 1) return null;
  if (rec.channel !== "beta" && rec.channel !== "stable") return null;
  if (typeof rec.version !== "string" || !SEMVER_PATTERN.test(rec.version)) {
    return null;
  }
  if (
    typeof rec.builtAt !== "string" ||
    !Number.isFinite(Date.parse(rec.builtAt))
  ) {
    return null;
  }
  if (typeof rec.commit !== "string" || !COMMIT_PATTERN.test(rec.commit)) {
    return null;
  }
  if (typeof rec.platform !== "string" || rec.platform.length === 0) {
    return null;
  }
  if (typeof rec.arch !== "string" || rec.arch.length === 0) return null;
  if (typeof rec.artifactUrl !== "string" || rec.artifactUrl.length === 0) {
    return null;
  }
  if (
    typeof rec.artifactSha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(rec.artifactSha256)
  ) {
    return null;
  }
  if (
    typeof rec.artifactSizeBytes !== "number" ||
    !Number.isSafeInteger(rec.artifactSizeBytes) ||
    rec.artifactSizeBytes <= 0
  ) {
    return null;
  }
  if (
    rec.minPreviousVersion !== undefined &&
    (typeof rec.minPreviousVersion !== "string" ||
      !SEMVER_PATTERN.test(rec.minPreviousVersion))
  ) {
    return null;
  }
  return {
    arch: rec.arch,
    artifactSha256: rec.artifactSha256,
    artifactSizeBytes: rec.artifactSizeBytes,
    artifactUrl: rec.artifactUrl,
    builtAt: rec.builtAt,
    channel: rec.channel,
    commit: rec.commit,
    ...(typeof rec.minPreviousVersion === "string"
      ? { minPreviousVersion: rec.minPreviousVersion }
      : {}),
    platform: rec.platform as NodeJS.Platform,
    schemaVersion: 1,
    version: rec.version,
  };
}

export function verifySignedUpdateFeedV1(input: {
  readonly envelope: SignedUpdateEnvelopeV1;
  readonly publicKeyPem: string;
  readonly currentVersion: string;
  readonly currentBuiltAt: string;
  readonly expectedPlatform: NodeJS.Platform;
  readonly expectedArch: string;
  readonly allowLoopbackHttp?: boolean;
}): VerifySignedUpdateResultV1 {
  const allowLoopbackHttp = input.allowLoopbackHttp === true;
  if (
    !input.envelope ||
    typeof input.envelope.manifestJson !== "string" ||
    typeof input.envelope.signatureBase64 !== "string" ||
    typeof input.envelope.keyId !== "string" ||
    input.envelope.keyId.trim().length === 0
  ) {
    return { ok: false, reason: "Invalid update envelope." };
  }

  const payloadBytes = Buffer.from(input.envelope.manifestJson, "utf8");
  let signatureBytes: Buffer;
  try {
    signatureBytes = Buffer.from(input.envelope.signatureBase64, "base64");
  } catch {
    return { ok: false, reason: "Malformed signature encoding." };
  }
  if (signatureBytes.length === 0) {
    return { ok: false, reason: "Missing update signature." };
  }

  let signatureValid: boolean;
  try {
    signatureValid = verify(
      null,
      payloadBytes,
      input.publicKeyPem,
      signatureBytes,
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return {
      ok: false,
      reason: "Update manifest signature failed verification.",
    };
  }

  const manifest = parseSignedUpdateManifest(input.envelope.manifestJson);
  if (!manifest) {
    return { ok: false, reason: "Update manifest failed schema validation." };
  }
  if (!isAllowedUpdateUrl(manifest.artifactUrl, allowLoopbackHttp)) {
    return { ok: false, reason: "Update artifact URL must use HTTPS." };
  }
  if (
    manifest.platform !== input.expectedPlatform ||
    manifest.arch !== input.expectedArch
  ) {
    return {
      ok: false,
      reason: "Update manifest targets a different platform or architecture.",
    };
  }

  const versionCmp = compareSemver(manifest.version, input.currentVersion);
  if (versionCmp === null) {
    return {
      ok: false,
      reason: "Invalid version format in update comparison.",
    };
  }
  if (versionCmp < 0) {
    return { ok: false, reason: "Update downgrade rejected." };
  }
  if (versionCmp === 0) {
    const candidateMs = Date.parse(manifest.builtAt);
    const currentMs = Date.parse(input.currentBuiltAt);
    if (
      !Number.isFinite(candidateMs) ||
      !Number.isFinite(currentMs) ||
      candidateMs <= currentMs
    ) {
      return {
        ok: false,
        reason: "Update is not newer than the current build.",
      };
    }
  }

  if (manifest.minPreviousVersion) {
    const minCmp = compareSemver(
      input.currentVersion,
      manifest.minPreviousVersion,
    );
    if (minCmp === null || minCmp < 0) {
      return {
        ok: false,
        reason: "Current version is below the minimum upgrade version.",
      };
    }
  }

  return { manifest, ok: true };
}

export function verifyUpdateArtifactBytesV1(
  bytes: Uint8Array,
  manifest: SignedUpdateManifestV1,
): { readonly ok: boolean; readonly reason?: string } {
  if (bytes.byteLength !== manifest.artifactSizeBytes) {
    return {
      ok: false,
      reason: "Artifact byte length does not match manifest.",
    };
  }
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== manifest.artifactSha256) {
    return { ok: false, reason: "Artifact SHA-256 digest mismatch." };
  }
  return { ok: true };
}

export async function fetchVerifiedUpdateManifestV1(input: {
  readonly feedUrl: string;
  readonly publicKeyPem: string;
  readonly currentVersion: string;
  readonly currentBuiltAt: string;
  readonly expectedPlatform: NodeJS.Platform;
  readonly expectedArch: string;
  readonly allowLoopbackHttp?: boolean;
  readonly fetcher?: typeof fetch;
}): Promise<VerifySignedUpdateResultV1> {
  const allowLoopbackHttp = input.allowLoopbackHttp === true;
  if (!isAllowedUpdateUrl(input.feedUrl, allowLoopbackHttp)) {
    return { ok: false, reason: "Update feed URL must use HTTPS." };
  }
  const runFetch = input.fetcher ?? globalThis.fetch;
  let response: Response;
  try {
    response = await runFetch(input.feedUrl, {
      headers: { Accept: "application/json" },
    });
  } catch {
    return { ok: false, reason: "Could not reach update feed." };
  }
  if (!response.ok) {
    return {
      ok: false,
      reason: `Update feed returned status ${response.status}.`,
    };
  }
  let envelope: SignedUpdateEnvelopeV1;
  try {
    envelope = (await response.json()) as SignedUpdateEnvelopeV1;
  } catch {
    return { ok: false, reason: "Update feed response was not valid JSON." };
  }
  return verifySignedUpdateFeedV1({
    allowLoopbackHttp,
    currentBuiltAt: input.currentBuiltAt,
    currentVersion: input.currentVersion,
    envelope,
    expectedArch: input.expectedArch,
    expectedPlatform: input.expectedPlatform,
    publicKeyPem: input.publicKeyPem,
  });
}
