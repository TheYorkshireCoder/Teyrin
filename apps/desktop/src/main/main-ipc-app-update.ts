import { app, dialog, shell } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  BUILD_STAMP_FILE,
  checkForAppUpdate,
  loadAppUpdateSettings,
  parseBuildStamp,
  parseFeedbackUrl,
  saveAppUpdateSettings,
  stageAppUpdate,
  type AppUpdateEnvironment,
  type AppUpdateStatusV1,
  type BuildStampV1,
} from "./app-update.js";
import {
  checkReleaseChannel,
  downloadRelease,
  readReleaseChannel,
  storeReleaseCheck,
  type ReleaseCheckV1,
} from "./app-release-channel.js";
import { countCrashes, crashLogPath } from "./crash-log.js";
import type { MainIpcContext } from "./main-context.js";
import { readPhoneLinkUrl } from "./phone-link.js";
import { parseReplyReport, sendReplyReport } from "./reply-report.js";
import {
  isStoreCopy,
  STORE_STARTUP_SETTINGS_URL,
  STORE_UPDATES_URL,
} from "./windows-store.js";

function currentBuildStamp(): BuildStampV1 | undefined {
  try {
    return parseBuildStamp(
      readFileSync(join(app.getAppPath(), BUILD_STAMP_FILE), "utf8"),
    );
  } catch {
    return undefined;
  }
}

function currentFeedbackUrl(): string | undefined {
  try {
    return parseFeedbackUrl(
      readFileSync(join(app.getAppPath(), BUILD_STAMP_FILE), "utf8"),
    );
  } catch {
    return undefined;
  }
}

function environment(): AppUpdateEnvironment {
  const stamp = currentBuildStamp();
  return {
    execPath: process.execPath,
    home: homedir(),
    isPackaged: app.isPackaged,
    platform: process.platform,
    settingsPath: join(app.getPath("userData"), "app-update.json"),
    ...(stamp ? { currentStamp: stamp } : {}),
  };
}

function describe(stamp: {
  commit?: string;
  builtAt?: string;
  branch?: string;
}): string {
  const when = stamp.builtAt
    ? new Date(stamp.builtAt).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "unknown time";
  return `build ${stamp.commit ?? "unknown"}${stamp.branch ? ` (${stamp.branch})` : ""}, made ${when}`;
}

/**
 * A released copy follows its signed feed; choosing a builds folder (the
 * owner's own Mac) takes precedence. Undefined means use the builds folder.
 */
async function checkRelease(): Promise<ReleaseCheckV1 | undefined> {
  const env = environment();
  if (isStoreCopy()) {
    return storeReleaseCheck(app.getVersion(), env.currentStamp);
  }
  if (loadAppUpdateSettings(env.settingsPath).folder) return undefined;
  const channel = readReleaseChannel(app.getAppPath());
  return channel
    ? checkReleaseChannel(channel, {
        ...env,
        arch: process.arch,
        currentVersion: app.getVersion(),
      })
    : undefined;
}

const DOWNLOAD_PAGE = "https://teyrin.app/download";

const REPLACES =
  "Teyrin will quit, swap in the new copy and reopen. Anything still running stops; chats and settings are kept. The previous copy is kept so you can go back.";

export function registerAppUpdateIpc(ctx: MainIpcContext): void {
  const { getPrimaryWindow, requireNativeConfirmation, secureHandle } = ctx;
  const reportServiceUrl = readPhoneLinkUrl(app.getAppPath());
  let installing = false;

  secureHandle(
    "teyrin:app-update:status",
    "workspace.read",
    async (): Promise<AppUpdateStatusV1> =>
      ((await checkRelease()) ?? (await checkForAppUpdate(environment())))
        .status,
  );

  // Asked every hour by an open window. Only a released copy has anywhere to
  // look, and the answer is a version number: nothing is downloaded.
  secureHandle("teyrin:app-update:ready", "workspace.read", async () => {
    const status = (await checkRelease())?.status;
    return status?.state === "available"
      ? {
          ...(status.byHand ? { byHand: true } : {}),
          version: status.candidate?.version ?? "",
        }
      : null;
  });

  secureHandle("teyrin:about:get", "workspace.read", () => ({
    canReportReplies: reportServiceUrl !== undefined,
    canSendFeedback: currentFeedbackUrl() !== undefined,
    crashes: countCrashes(app.getPath("userData")),
    version: app.getVersion(),
  }));

  secureHandle("teyrin:about:send-feedback", "workspace.read", async () => {
    const url = currentFeedbackUrl();
    if (url) await shell.openExternal(url);
    return { opened: url !== undefined };
  });

  secureHandle(
    "teyrin:about:report-reply",
    "workspace.read",
    async (input: unknown) => {
      if (!reportServiceUrl) throw new Error("Reports aren't set up here.");
      await sendReplyReport(parseReplyReport(input), {
        appVersion: app.getVersion(),
        platform: process.platform,
        serviceUrl: reportServiceUrl,
      });
      return { sent: true };
    },
  );

  secureHandle(
    "teyrin:about:open-startup-settings",
    "workspace.read",
    async () => {
      if (!isStoreCopy()) return { opened: false };
      await shell.openExternal(STORE_STARTUP_SETTINGS_URL);
      return { opened: true };
    },
  );

  secureHandle("teyrin:about:show-crashes", "workspace.read", () => {
    const path = crashLogPath(app.getPath("userData"));
    if (existsSync(path)) shell.showItemInFolder(path);
    return { shown: existsSync(path) };
  });

  secureHandle(
    "teyrin:app-update:choose-folder",
    "workspace.configure",
    async (): Promise<AppUpdateStatusV1 | { readonly cancelled: true }> => {
      if (isStoreCopy()) {
        throw new Error("The Microsoft Store keeps Teyrin up to date.");
      }
      const env = environment();
      const current = loadAppUpdateSettings(env.settingsPath);
      const window = getPrimaryWindow();
      const options: Electron.OpenDialogOptions = {
        buttonLabel: "Use this folder",
        message: "Choose the folder your Teyrin builds go to.",
        properties: ["openDirectory"],
        title: "Teyrin builds folder",
        ...(current.folder ? { defaultPath: current.folder } : {}),
      };
      const picked = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options);
      const folder = picked.filePaths[0];
      if (picked.canceled || !folder) return { cancelled: true };
      saveAppUpdateSettings(env.settingsPath, { folder, schemaVersion: 1 });
      return (await checkForAppUpdate(env)).status;
    },
  );

  secureHandle("teyrin:app-update:install", "workspace.configure", async () => {
    if (installing) throw new Error("An update is already being installed.");
    installing = true;
    try {
      if (isStoreCopy()) {
        await shell.openExternal(STORE_UPDATES_URL);
        return { opened: true } as const;
      }
      // Check again here: the renderer's earlier view is never trusted.
      const release = await checkRelease();
      if (release) {
        const { offer, status } = release;
        if (status.byHand && status.state === "available") {
          await shell.openExternal(DOWNLOAD_PAGE);
          return { opened: true } as const;
        }
        if (!offer) throw new Error(release.status.message);
        await requireNativeConfirmation(
          "Install Teyrin update",
          `Download and install Teyrin ${offer.manifest.version}?\n\n${REPLACES}`,
        );
        const userData = app.getPath("userData");
        const { discard, plan } = await downloadRelease(offer, {
          folder: join(userData, "update-download"),
        });
        try {
          const scheduled = await stageAppUpdate(plan, {
            pid: process.pid,
            relaunch: true,
            userData,
          });
          setTimeout(() => app.quit(), 250);
          return {
            installing: true,
            previousCopy: scheduled.backupApp,
          } as const;
        } finally {
          discard();
        }
      }
      const { plan, status } = await checkForAppUpdate(environment());
      if (!plan || status.state !== "available") {
        throw new Error(status.message);
      }
      const current = status.current;
      await requireNativeConfirmation(
        "Install Teyrin update",
        [
          `Install ${describe(plan.candidateStamp)}?`,
          current?.commit
            ? `It replaces ${describe(current)}.`
            : "It replaces the copy of Teyrin you're using now.",
          REPLACES,
        ].join("\n\n"),
      );
      const scheduled = await stageAppUpdate(plan, {
        pid: process.pid,
        relaunch: true,
        userData: app.getPath("userData"),
      });
      setTimeout(() => app.quit(), 250);
      return { installing: true, previousCopy: scheduled.backupApp } as const;
    } finally {
      installing = false;
    }
  });
}
