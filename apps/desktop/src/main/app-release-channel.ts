import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

import {
  appBundleFromExecPath,
  fetchVerifiedUpdateManifestV1,
  readBuildStampFromBundle,
  readCodeSignature,
  runCommand,
  TEYRIN_BUNDLE_ID,
  type AppUpdateEnvironment,
  type AppUpdatePlanV1,
  type AppUpdateStatusV1,
  type RunCommand,
  type SignedUpdateManifestV1,
} from "./app-update.js";

/**
 * Updates for people who installed a released Teyrin.
 *
 * The feed address and its public key are fixed when the release is built
 * (scripts/write-build-info.mjs), never set by a page, a chat or a setting. An
 * update has to pass three separate checks: the feed is signed with the
 * release key, the download matches the size and SHA-256 in it, and the app
 * inside carries the same Apple developer signature as the copy running now.
 */
export const RELEASE_CHANNEL_FILE = join(
  "dist",
  "main",
  "release-channel.json",
);

/** Larger than any Teyrin build; stops a bad feed from filling the disk. */
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const FEED_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

export interface ReleaseChannelV1 {
  readonly schemaVersion: 1;
  readonly feedUrl: string;
  readonly publicKeyPem: string;
}

export function parseReleaseChannel(raw: string): ReleaseChannelV1 | undefined {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      value["schemaVersion"] !== 1 ||
      typeof value["feedUrl"] !== "string" ||
      new URL(value["feedUrl"]).protocol !== "https:" ||
      typeof value["publicKeyPem"] !== "string" ||
      !value["publicKeyPem"].includes("BEGIN PUBLIC KEY")
    ) {
      return undefined;
    }
    return {
      feedUrl: value["feedUrl"],
      publicKeyPem: value["publicKeyPem"],
      schemaVersion: 1,
    };
  } catch {
    return undefined;
  }
}

export function readReleaseChannel(
  appPath: string,
): ReleaseChannelV1 | undefined {
  try {
    return parseReleaseChannel(
      readFileSync(join(appPath, RELEASE_CHANNEL_FILE), "utf8"),
    );
  } catch {
    return undefined;
  }
}

export interface ReleaseCheckEnvironment extends AppUpdateEnvironment {
  readonly arch: string;
  readonly currentVersion: string;
  readonly fetcher?: typeof fetch;
}

export interface ReleaseCheckV1 {
  readonly status: AppUpdateStatusV1;
  readonly offer?: {
    readonly currentApp: string;
    readonly manifest: SignedUpdateManifestV1;
    readonly teamId: string;
  };
}

/** The Microsoft Store installs new versions, so Teyrin looks for none. */
export function storeReleaseCheck(
  currentVersion: string,
  stamp: AppUpdateEnvironment["currentStamp"],
): ReleaseCheckV1 {
  return {
    status: {
      ...(stamp
        ? {
            current: {
              builtAt: stamp.builtAt,
              commit: stamp.commit,
              dirty: stamp.dirty,
              version: currentVersion,
            },
          }
        : {}),
      folderChosen: false,
      message: "The Microsoft Store keeps Teyrin up to date.",
      schemaVersion: 1,
      source: "store",
      state: "up_to_date",
    },
  };
}

/** Reasons from the feed check that mean there is simply nothing newer. */
const NOTHING_NEWER = /not newer|downgrade/iu;

export async function checkReleaseChannel(
  channel: ReleaseChannelV1,
  env: ReleaseCheckEnvironment,
): Promise<ReleaseCheckV1> {
  const stamp = env.currentStamp;
  const base = {
    folderChosen: false,
    schemaVersion: 1 as const,
    source: "release" as const,
    ...(stamp
      ? {
          current: {
            builtAt: stamp.builtAt,
            commit: stamp.commit,
            dirty: stamp.dirty,
            version: env.currentVersion,
          },
        }
      : {}),
  };
  const answer = (
    state: AppUpdateStatusV1["state"],
    message: string,
  ): ReleaseCheckV1 => ({ status: { ...base, message, state } });

  // Only a Mac copy can check a replacement against its own signature. On the
  // others the news is signed and the system's installer does the rest.
  const byHand =
    env.isPackaged && (env.platform === "linux" || env.platform === "win32");
  const currentApp =
    env.platform === "darwin" && env.isPackaged
      ? appBundleFromExecPath(env.execPath)
      : undefined;
  if ((!currentApp && !byHand) || !stamp) {
    return answer(
      "unsupported",
      "This copy of Teyrin can't update itself. Download the new version and install it over this one.",
    );
  }
  const runFetch = env.fetcher ?? globalThis.fetch;
  const checked = await fetchVerifiedUpdateManifestV1({
    currentBuiltAt: stamp.builtAt,
    currentVersion: env.currentVersion,
    expectedArch: env.arch,
    expectedPlatform: env.platform,
    // One Linux build makes packages for both kinds of processor.
    feedUrl: channel.feedUrl.replace("{arch}", env.arch),
    fetcher: (url, init) =>
      runFetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
      }),
    publicKeyPem: channel.publicKeyPem,
  });
  if (!checked.ok || !checked.manifest) {
    const reason = checked.reason ?? "The update could not be checked.";
    if (NOTHING_NEWER.test(reason)) {
      return answer("up_to_date", "You have the latest version.");
    }
    return /reach|status/iu.test(reason)
      ? answer(
          "blocked",
          "Teyrin couldn't reach the update service. Try again later.",
        )
      : answer("blocked", `The update was refused: ${reason}`);
  }
  const { manifest } = checked;
  const candidate = {
    builtAt: manifest.builtAt,
    commit: manifest.commit,
    version: manifest.version,
  };
  if (!currentApp) {
    return {
      status: {
        ...base,
        byHand: true,
        candidate,
        message: `Teyrin ${manifest.version} is out. Download it and install it over this copy; your chats and settings are kept.`,
        state: "available",
      },
    };
  }
  if (manifest.artifactSizeBytes > MAX_DOWNLOAD_BYTES) {
    return answer("blocked", "The update was refused: it is too large.");
  }
  const installed = await (env.readSignature ?? defaultSignature)(currentApp);
  if (!installed.valid || !installed.teamId) {
    return answer(
      "blocked",
      "This copy of Teyrin isn't a signed release, so Teyrin can't confirm an update matches it. Download the new version and install it by hand.",
    );
  }
  return {
    offer: { currentApp, manifest, teamId: installed.teamId },
    status: {
      ...base,
      candidate,
      message: `Teyrin ${manifest.version} is ready to install.`,
      state: "available",
    },
  };
}

const defaultSignature = (bundle: string, expectedTeamId?: string) =>
  readCodeSignature(bundle, runCommand, expectedTeamId);

/** Saves the download, refusing it as soon as it differs from the feed. */
async function saveVerified(
  manifest: SignedUpdateManifestV1,
  target: string,
  fetcher: typeof fetch,
): Promise<void> {
  const response = await fetcher(manifest.artifactUrl, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error("The update could not be downloaded. Try again later.");
  }
  // Release hosts redirect to their storage; that has to be HTTPS as well.
  if (response.url && new URL(response.url).protocol !== "https:") {
    throw new Error("The update was refused: its download isn't secure.");
  }
  const hash = createHash("sha256");
  const file = await open(target, "wx", 0o600);
  let size = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > manifest.artifactSizeBytes) break;
      hash.update(chunk);
      await file.write(chunk);
    }
  } finally {
    await file.close();
  }
  if (
    size !== manifest.artifactSizeBytes ||
    hash.digest("hex") !== manifest.artifactSha256
  ) {
    throw new Error(
      "The update was refused: the download doesn't match the release.",
    );
  }
}

/**
 * Downloads and unpacks a release, and checks the app inside. The caller
 * stages the returned plan (which checks the copy again), then discards.
 */
export async function downloadRelease(
  offer: NonNullable<ReleaseCheckV1["offer"]>,
  env: {
    readonly folder: string;
    readonly fetcher?: typeof fetch;
    readonly run?: RunCommand;
    readonly readSignature?: AppUpdateEnvironment["readSignature"];
    readonly readStamp?: AppUpdateEnvironment["readStamp"];
  },
): Promise<{ readonly plan: AppUpdatePlanV1; readonly discard: () => void }> {
  const run = env.run ?? runCommand;
  mkdirSync(env.folder, { recursive: true });
  const work = mkdtempSync(join(env.folder, "release-"));
  const discard = () => {
    // Electron reads app.asar as a folder, so removal goes through rm(1).
    void run("/bin/rm", ["-rf", work]).catch(() => undefined);
  };
  try {
    const archive = join(work, "Teyrin.zip");
    await saveVerified(
      offer.manifest,
      archive,
      env.fetcher ?? globalThis.fetch,
    );
    const unpacked = join(work, "unpacked");
    const result = await run("/usr/bin/ditto", ["-x", "-k", archive, unpacked]);
    rmSync(archive, { force: true });
    if (result.code !== 0) throw new Error("The update could not be unpacked.");
    const candidateApp = join(unpacked, "Teyrin.app");
    const signature = await (env.readSignature ?? defaultSignature)(
      candidateApp,
      offer.teamId,
    );
    if (
      !signature.valid ||
      signature.identifier !== TEYRIN_BUNDLE_ID ||
      signature.teamId !== offer.teamId
    ) {
      throw new Error(
        "The update was refused: it isn't signed by Teyrin's developer.",
      );
    }
    const stamp = (env.readStamp ?? readBuildStampFromBundle)(candidateApp);
    if (
      !stamp ||
      stamp.commit !== offer.manifest.commit ||
      stamp.builtAt !== offer.manifest.builtAt
    ) {
      throw new Error(
        "The update was refused: the app inside isn't the one announced.",
      );
    }
    return {
      discard,
      plan: {
        candidateApp,
        candidateStamp: stamp,
        currentApp: offer.currentApp,
        teamId: offer.teamId,
      },
    };
  } catch (error) {
    discard();
    throw error;
  }
}
