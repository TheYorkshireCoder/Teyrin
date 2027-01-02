import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  protocol,
  safeStorage,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from "electron";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  basename,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";

import type {
  ControlPlaneCapabilityV2,
  WorkspaceMutationRequestV1,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { FounderStateRepository } from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import {
  chromeExtensionPlaces,
  refreshChromeExtension,
} from "./chrome-extension-folder.js";
import { ApprovalBrokerV1 } from "./approval-broker.js";
import { readStandingToolPermissions } from "./standing-tool-permissions.js";
import { HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1 } from "./autonomy-presets.js";
import { setChatDiagnosticsDirectory } from "./chat-diagnostics.js";
import { setStepTimingDirectory } from "./step-timing.js";
import type { CollabHostService } from "./collab-host.js";
import { startCollabSharing, type CollabSharingV1 } from "./collab-sharing.js";
import { createReloadLimit, recordCrash } from "./crash-log.js";
import { connectedServices } from "./connected-services.js";
import { connectorSignIn } from "./connector-auth.js";
import { ChromeBridge } from "./browser-chrome-bridge.js";
import { BrowserPane } from "./browser-pane.js";
import { CodePagePreview } from "./code-page-preview.js";
import { buildSafeContextMenuTemplate } from "./context-menu.js";
import { guardPageFromControlInput } from "./control-input-guard.js";
import {
  createControlStopPill,
  usesControlStopPill,
} from "./control-stop-pill.js";
import {
  ControlStopOverlayV1,
  defaultControlStopAccelerator,
  defaultControlStopHotkeyLabel,
} from "./control-stop-overlay.js";
import { DesktopSessionAuthority } from "./desktop-session.js";
import { DeveloperDesktopRuntime } from "./developer-runtime.js";
import { registerFileViewScheme } from "./file-page-view.js";
import { FounderDesktopRuntime } from "./founder-runtime.js";
import { GoogleDesktopRuntime } from "./google-runtime.js";
import { approvedDevelopmentUrl, isTrustedIpcSender } from "./ipc-security.js";
import {
  isTestCopyLaunch,
  testCopyUserDataDir,
  testCopyWindowTitle,
} from "./test-copy.js";
import { hydrateMacOsProcessPath } from "./macos-path.js";
import type { McpServerToolDetailV1 } from "./mcp-hub.js";
import { MicrosoftDesktopRuntime } from "./microsoft-runtime.js";
import { PrivateVaultService } from "./private-vault.js";
import { computeProactiveSourceCoverage } from "./persistent-agents.js";
import { ProactiveHeartbeatService } from "./proactive-heartbeat.js";
import {
  buildQuickCaptureRendererUrl,
  QuickCaptureManager,
  type QuickCapturePayloadV1,
} from "./quick-capture.js";
import type { DesktopScheduledTaskRuntime } from "./scheduled-task-runtime.js";
import {
  assertSecureKeyEntrySecret,
  createSecureKeyEntryMarkup,
  type SecureKeyEntryRequest,
} from "./secure-key-entry.js";
import { establishSingleInstance } from "./single-instance.js";
import { SkillsStudioService } from "./skills-studio.js";
import {
  prepareLocalStorage,
  startStorageMaintenance,
} from "./storage-maintenance.js";
import {
  LINUX_KEYRING_MESSAGE,
  lacksLinuxKeyring,
  linuxPasswordStore,
  syncLinuxAutostart,
} from "./linux-desktop.js";
import {
  formatTrayStatusSummary,
  isBackgroundLaunch,
  resolveLoginItemSettings,
  resolveTrayIconAssetCandidates,
  shouldHideToTrayOnClose,
  shouldShutdownOnWindowAllClosed,
} from "./tray-lifecycle.js";
import { applyStoreFolders, isStoreCopy } from "./windows-store.js";
import { DesktopVoiceRuntime } from "./voice-runtime.js";
import {
  presentPrimaryWindowMaximized,
  whenReadyToPresent,
} from "./window-startup.js";
import { DesktopWorkspaceRuntime } from "./workspace-runtime.js";
import { commitWorkspaceSwitch } from "./workspace-switch.js";
import type { ActiveChatOperationV1, MainIpcContext } from "./main-context.js";
import {
  createChatOperations,
  privateVaultStatusView,
  registerChatAndFilesIpc,
} from "./main-ipc-chat.js";
import { registerAppUpdateIpc } from "./main-ipc-app-update.js";
import {
  getCloudSyncRuntime,
  notifyMobilePushWakeBestEffort,
  readComputerCloudStatus,
  registerCloudSyncIpc,
} from "./main-ipc-cloud-sync.js";
import { readBillingChannel } from "./subscription.js";
import {
  openSubscription,
  registerSubscriptionIpc,
} from "./main-ipc-subscription.js";
import { registerBuildReleaseIpc } from "./main-ipc-build-release.js";
import {
  createElectronGoalKeepAwake,
  registerCodeAndOrchestrateIpc,
} from "./main-ipc-code-orchestrate.js";
import {
  registerConnectorCatalogueIpc,
  registerDeveloperIpc,
  registerGoogleIpc,
  registerMcpAndPersonalConnectorsIpc,
  registerMicrosoftIpc,
  registerModelCatalogueIpc,
} from "./main-ipc-connectors.js";
import { sweepOrphanedVerifierProcesses } from "./orchestrator-runtime.js";
import { registerSettingsAndMemoryIpc } from "./main-ipc-settings-memory.js";
import { registerPersistentAgentsIpc } from "./main-ipc-agents.js";
import {
  requireIdentifier,
  requireRecord,
  requireText,
} from "./main-ipc-validation.js";
import {
  buildProactiveCollectors,
  createCompanionLifecycleController,
  createScheduledTaskRuntimeForMain,
} from "./main-runtime-lifecycle.js";

let founderRuntime: FounderDesktopRuntime | undefined;
let founderRuntimeError: Error | undefined;
let skillsStudio: SkillsStudioService | undefined;
let quickCaptureManager: QuickCaptureManager | undefined;
let controlStopOverlay: ControlStopOverlayV1 | undefined;
let emergencyStopShortcutRegistered = false;
let proactiveHeartbeat: ProactiveHeartbeatService | undefined;
let proactiveHeartbeatError: Error | undefined;
let privateVault: PrivateVaultService | undefined;
let collabSharing: CollabSharingV1 | undefined;
let collabHostError: Error | undefined;
let voiceRuntime: DesktopVoiceRuntime | undefined;
let developerRuntime: DeveloperDesktopRuntime | undefined;
let developerRuntimeError: Error | undefined;
let googleRuntime: GoogleDesktopRuntime | undefined;
let googleRuntimeError: Error | undefined;
let microsoftRuntime: MicrosoftDesktopRuntime | undefined;
let microsoftRuntimeError: Error | undefined;
let scheduledTaskRuntime: DesktopScheduledTaskRuntime | undefined;
let scheduledTaskRuntimeError: Error | undefined;
let storageMaintenance: { stop(): void } | undefined;
let primaryWindow: BrowserWindow | undefined;
let activeTitleBarThemePreference: "dark" | "light" | "system" = "system";
let nativeThemeListenerAttached = false;

const TITLE_BAR_OVERLAY_HEIGHT = 36;
const TITLE_BAR_TRANSPARENT_COLOR = "#00000000";
const TITLE_BAR_DARK_SYMBOL_COLOR = "#f0f2f5";
const TITLE_BAR_LIGHT_SYMBOL_COLOR = "#111318";
const WINDOW_BG_DARK = "#0e1014";
const WINDOW_BG_LIGHT = "#ffffff";
const MAX_ARTIFACT_PREVIEW_PAGES = 20;
const MAX_ARTIFACT_PREVIEW_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_STORED_IMAGE_ARTIFACT_JSON_BYTES = 6 * 1024 * 1024;
const ARTIFACT_PREVIEW_PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const ARTIFACT_PDF_PLACEHOLDER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=";
const SAFE_ARTIFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const HEX_COLOR_6_OR_8_PATTERN = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/u;
const HEX_COLOR_6_PATTERN = /^#[0-9a-fA-F]{6}$/u;

interface ArtifactPreviewPageV1 {
  readonly dataUrl: string;
  readonly page: number;
}

interface TitleBarThemeResultV1 {
  readonly applied: boolean;
  readonly color: string;
  readonly height: number;
  readonly symbolColor: string;
  readonly theme: "dark" | "light";
}

function resolveTitleBarTheme(
  preference?: "dark" | "light" | "system",
): "dark" | "light" {
  if (preference === "dark" || preference === "light") return preference;
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

function titleBarOverlayForTheme(
  theme: "dark" | "light",
  overrides?: {
    readonly color?: string;
    readonly height?: number;
    readonly symbolColor?: string;
  },
): {
  readonly color: string;
  readonly height: number;
  readonly symbolColor: string;
} {
  return {
    color: overrides?.color ?? TITLE_BAR_TRANSPARENT_COLOR,
    height: overrides?.height ?? TITLE_BAR_OVERLAY_HEIGHT,
    symbolColor:
      overrides?.symbolColor ??
      (theme === "dark"
        ? TITLE_BAR_DARK_SYMBOL_COLOR
        : TITLE_BAR_LIGHT_SYMBOL_COLOR),
  };
}

function applyPrimaryWindowTitleBarTheme(options?: {
  readonly color?: string;
  readonly height?: number;
  readonly preference?: "dark" | "light" | "system";
  readonly symbolColor?: string;
}): TitleBarThemeResultV1 {
  if (options?.preference !== undefined) {
    activeTitleBarThemePreference = options.preference;
    // The Mac title bar, menus and system dialogs are drawn by macOS, which
    // follows this rather than the page's theme.
    if (nativeTheme.themeSource !== options.preference) {
      nativeTheme.themeSource = options.preference;
    }
  }
  const theme = resolveTitleBarTheme(activeTitleBarThemePreference);
  const overlay = titleBarOverlayForTheme(theme, {
    ...(options?.color ? { color: options.color } : {}),
    ...(options?.height ? { height: options.height } : {}),
    ...(options?.symbolColor ? { symbolColor: options.symbolColor } : {}),
  });
  let applied = false;
  if (
    process.platform === "win32" &&
    primaryWindow &&
    !primaryWindow.isDestroyed() &&
    typeof primaryWindow.setTitleBarOverlay === "function"
  ) {
    try {
      primaryWindow.setTitleBarOverlay(overlay);
      applied = true;
    } catch {
      applied = false;
    }
  }
  return {
    applied,
    color: overlay.color,
    height: overlay.height,
    symbolColor: overlay.symbolColor,
    theme,
  };
}

const orchestratorKeepAwake = createElectronGoalKeepAwake();

function parseTitleBarThemeInput(input: unknown): {
  readonly color?: string;
  readonly height?: number;
  readonly preference?: "dark" | "light" | "system";
  readonly symbolColor?: string;
} {
  if (input === "dark" || input === "light" || input === "system") {
    return { preference: input };
  }
  const record = requireRecord(input);
  const allowed = new Set([
    "color",
    "height",
    "isDark",
    "preference",
    "symbolColor",
    "theme",
  ]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new TypeError(`Title bar theme payload must not contain ${key}.`);
    }
  }
  let preference: "dark" | "light" | "system" | undefined;
  const rawTheme = record["theme"] ?? record["preference"];
  if (rawTheme !== undefined) {
    if (rawTheme !== "dark" && rawTheme !== "light" && rawTheme !== "system") {
      throw new TypeError(
        'Title bar theme must be "dark", "light", or "system".',
      );
    }
    preference = rawTheme;
  } else if (record["isDark"] !== undefined) {
    if (typeof record["isDark"] !== "boolean") {
      throw new TypeError("Title bar isDark flag must be a boolean.");
    }
    preference = record["isDark"] ? "dark" : "light";
  }
  const rawColor = record["color"];
  let color: string | undefined;
  if (rawColor !== undefined) {
    if (
      typeof rawColor !== "string" ||
      !HEX_COLOR_6_OR_8_PATTERN.test(rawColor)
    ) {
      throw new TypeError(
        "Title bar color must be a #RRGGBB or #RRGGBBAA hex string.",
      );
    }
    color = rawColor;
  }
  const rawSymbolColor = record["symbolColor"];
  let symbolColor: string | undefined;
  if (rawSymbolColor !== undefined) {
    if (
      typeof rawSymbolColor !== "string" ||
      !HEX_COLOR_6_PATTERN.test(rawSymbolColor)
    ) {
      throw new TypeError(
        "Title bar symbolColor must be a #RRGGBB hex string.",
      );
    }
    symbolColor = rawSymbolColor;
  }
  const rawHeight = record["height"];
  let height: number | undefined;
  if (rawHeight !== undefined) {
    if (
      typeof rawHeight !== "number" ||
      !Number.isSafeInteger(rawHeight) ||
      rawHeight < 24 ||
      rawHeight > 64
    ) {
      throw new TypeError(
        "Title bar height must be an integer between 24 and 64.",
      );
    }
    height = rawHeight;
  }
  return {
    ...(color !== undefined ? { color } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(preference !== undefined ? { preference } : {}),
    ...(symbolColor !== undefined ? { symbolColor } : {}),
  };
}

let workspaceRuntime: DesktopWorkspaceRuntime | undefined;
let workspaceRuntimeError: Error | undefined;
let desktopTray: Tray | undefined;
let isQuitting = false;
let resourcesCleanedUp = false;
const startedInBackground = isBackgroundLaunch(process.argv);
const desktopSession = new DesktopSessionAuthority();
const HIGH_RISK_ALWAYS_ALLOW_SET = new Set<string>(
  HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1,
);
const approvalBroker = new ApprovalBrokerV1({
  isBypassPermissionsEnabled: () =>
    founderRuntime?.getBypassPermissions().enabled === true,
  standingPermissions: () =>
    readStandingToolPermissions(
      founderRuntime?.loadStandingToolPermissions() ?? [],
    ),
  alwaysAllowedStore: {
    allowAlways: (toolName) => {
      founderRuntime?.allowAlwaysTool(toolName);
    },
    isAlwaysAllowed: (toolName) =>
      !HIGH_RISK_ALWAYS_ALLOW_SET.has(toolName) &&
      (founderRuntime?.getAlwaysAllowedTools().includes(toolName) ?? false),
  },
});
const activeChatOperations = new Map<string, ActiveChatOperationV1>();
const activeChatCompletions = new Map<string, Promise<void>>();
/** Session-scoped consent only; a new session or workspace always prompts again. */
const activeWorkspaceOperations = new Set<Promise<unknown>>();
let workspaceSwitch: Promise<unknown> = Promise.resolve();
let projectSwitch: Promise<unknown> = Promise.resolve();
let projectSwitching = false;
let secureKeyEntry:
  | {
      readonly configure: (apiKey: string) => Promise<unknown>;
      readonly label: string;
      readonly request: SecureKeyEntryRequest;
      readonly window: BrowserWindow;
      settled: boolean;
      readonly reject: (reason: Error) => void;
      readonly resolve: (value: unknown) => void;
    }
  | undefined;

const chatOperations = createChatOperations({
  activeChatCompletions,
  activeChatOperations,
  approvalBroker,
  desktopSession,
  getCompanionServer: () => companionLifecycle.getCompanionServer(),
  getDeveloperRuntime: () => developerRuntime,
  getGoogleRuntime: () => googleRuntime,
  getMicrosoftRuntime: () => microsoftRuntime,
  getPrimaryWindow: () => primaryWindow,
  highRiskAlwaysAllowSet: HIGH_RISK_ALWAYS_ALLOW_SET,
  isCurrentSession,
  notifyDesktopConversationsChanged,
  requireFounderRuntime,
  requireMicrosoftRuntime,
});

const companionLifecycle = createCompanionLifecycleController({
  activeChatOperations,
  approvalBroker,
  cancelChatOperation: chatOperations.cancelChatOperation,
  enqueueProjectSwitch,
  getDeveloperRuntime: () => developerRuntime,
  getFounderRuntime: () => founderRuntime,
  getGoogleRuntime: () => googleRuntime,
  getMicrosoftRuntime: () => microsoftRuntime,
  getProactiveHeartbeat: () => proactiveHeartbeat,
  launchCompanionChatOperation: chatOperations.launchCompanionChatOperation,
  requireFounderRuntime,
  requireProactiveHeartbeat,
  requireScheduledTaskRuntime,
  requireWorkspaceRuntime,
  onBypassPermissionsChanged: (enabled) => {
    if (
      primaryWindow &&
      !primaryWindow.isDestroyed() &&
      !primaryWindow.webContents.isDestroyed()
    ) {
      primaryWindow.webContents.send(
        "teyrin:safety:bypass-permissions-changed",
        {
          enabled,
        },
      );
    }
  },
  confirmBypassPermissions: async () => {
    // The question has to be seen: bring Teyrin forward on this computer.
    if (primaryWindow && !primaryWindow.isDestroyed()) {
      if (primaryWindow.isMinimized()) primaryWindow.restore();
      primaryWindow.show();
    }
    await requireNativeConfirmation(
      "Your phone asked to turn on Bypass Permissions",
      "Let Teyrin run coding commands, file edits, Git actions, browser and routine tools without asking each time? Purchases, payments and deleting your data will still ask. If you did not ask for this on your phone, choose Cancel.",
    );
  },
  openConnectionSetup: (connectionId) => {
    showOrCreatePrimaryWindow();
    const target = primaryWindow;
    if (!target || target.isDestroyed()) return;
    const send = () =>
      target.webContents.send("teyrin:connectors:open", { connectionId });
    if (target.webContents.isLoading()) {
      target.webContents.once("did-finish-load", send);
    } else {
      send();
    }
  },
  getComputerCloudStatus: readComputerCloudStatus,
  requestCloudSyncHandoff: async (deviceName, options) => {
    const cloudSyncRuntime = getCloudSyncRuntime();
    // Subscribing covers the owner's phones, once each. A phone that asks again
    // is one the owner is asked about.
    const handoff = cloudSyncRuntime
      ? await (await cloudSyncRuntime).exportPhoneHandoffData()
      : { syncEnabled: false, syncProviderKeys: false };
    const isFirstTime =
      handoff.syncEnabled &&
      options?.deviceId !== undefined &&
      (await (await cloudSyncRuntime)?.linkPhoneOnce(options.deviceId)) ===
        true;
    if (options?.automatic && !isFirstTime) return undefined;
    const preAuthorized = options?.preAuthorized === true || isFirstTime;
    if (!preAuthorized && primaryWindow && !primaryWindow.isDestroyed()) {
      if (primaryWindow.isMinimized()) primaryWindow.restore();
      primaryWindow.show();
    }
    const sub = await openSubscription();
    const paid = await sub.paidLicence().catch(() => undefined);
    const billingChannel = readBillingChannel(app.getAppPath());

    const parts: string[] = [];
    if (paid) {
      parts.push(
        `• A one-time activation code for your ${paid.planName} plan so your phone can use Cloud Chat while this computer is off.`,
      );
    }
    if (handoff.syncEnabled && handoff.recoveryKey) {
      parts.push(
        handoff.syncProviderKeys
          ? "• Your encrypted Cloud Sync recovery key (so your phone can sync chats, projects and your opt-in synced AI model API keys)."
          : "• Your encrypted Cloud Sync recovery key (so your phone can sync chats and projects directly while this computer is off).",
      );
    }
    if (parts.length === 0) {
      return {
        ...(billingChannel ? { billingUrl: billingChannel.serviceUrl } : {}),
        ...(handoff.serviceUrl ? { syncServiceUrl: handoff.serviceUrl } : {}),
        syncEnabled: false,
        syncProviderKeys: false,
      };
    }

    if (!preAuthorized) {
      await requireNativeConfirmation(
        `Link "${deviceName}" to Cloud Chat & Sync`,
        `Your phone "${deviceName}" asked to import:\n\n${parts.join("\n")}\n\nEverything travels over your encrypted phone link and stays inside your phone's secure keystore. If you did not request this on your phone, choose Cancel.`,
      );
    }

    let activationCode: string | undefined;
    if (paid) {
      const minted = await sub.addComputer().catch(() => undefined);
      activationCode = minted?.code;
    }

    return {
      ...(activationCode ? { activationCode } : {}),
      ...(billingChannel ? { billingUrl: billingChannel.serviceUrl } : {}),
      ...(paid ? { planId: paid.planId, planName: paid.planName } : {}),
      ...(handoff.syncEnabled && handoff.recoveryKey
        ? { recoveryKey: handoff.recoveryKey }
        : {}),
      syncEnabled: handoff.syncEnabled,
      syncProviderKeys: handoff.syncProviderKeys,
      ...(handoff.serviceUrl ? { syncServiceUrl: handoff.serviceUrl } : {}),
    };
  },
  syncDesktopTray,
  syncLoginItemSetting,
});

const notifiedPendingApprovalIds = new Set<string>();
approvalBroker.onChanged((snapshot) => {
  if (
    primaryWindow &&
    !primaryWindow.isDestroyed() &&
    !primaryWindow.webContents.isDestroyed()
  ) {
    primaryWindow.webContents.send("teyrin:approvals:changed", snapshot);
  }
  companionLifecycle
    .getCompanionServer()
    ?.publishApprovalsChanged(snapshot.pending);

  const currentPendingIds = new Set<string>();
  for (const item of snapshot.pending) {
    currentPendingIds.add(item.approvalId);
    if (!notifiedPendingApprovalIds.has(item.approvalId)) {
      notifiedPendingApprovalIds.add(item.approvalId);
      notifyMobilePushWakeBestEffort("approval_needed", item.approvalId);
    }
  }
  for (const prevId of [...notifiedPendingApprovalIds]) {
    if (!currentPendingIds.has(prevId)) {
      notifiedPendingApprovalIds.delete(prevId);
    }
  }
});

const browserPane = new BrowserPane({
  getWindow: () => primaryWindow,
  onChanged: (state) => {
    const window = primaryWindow;
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send("teyrin:browser-pane:changed", state);
    }
  },
  onEscape: () => {
    if (emergencyStopShortcutRegistered) return;
    void founderRuntime
      ?.stopBrowserControl("Stopped by owner with Escape")
      .catch(() => undefined);
  },
});

const codePagePreview = new CodePagePreview();

let chromeBridgeInstance: ChromeBridge | undefined;
/** The link to the owner's own Chrome; it only listens once they choose it. */
function getChromeBridge(): ChromeBridge {
  chromeBridgeInstance ??= new ChromeBridge({
    encryption: {
      decrypt: (encrypted) => safeStorage.decryptString(encrypted),
      encrypt: (plaintext) => safeStorage.encryptString(plaintext),
    },
    onChanged: (state) => {
      const window = primaryWindow;
      if (
        window &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        window.webContents.send("teyrin:browser-chrome:changed", state);
      }
    },
    onStopped: () => {
      void founderRuntime
        ?.stopBrowserControl("Stopped by owner in Chrome")
        .catch(() => undefined);
    },
    storePath: join(app.getPath("userData"), "chrome-pairing.bin"),
  });
  return chromeBridgeInstance;
}

const mainIpcContext: MainIpcContext = {
  activeChatCompletions,
  activeChatOperations,
  approvalBroker,
  applyPrimaryWindowTitleBarTheme,
  assertTrustedQuickCaptureOrPrimarySender,
  cancelChatOperation: chatOperations.cancelChatOperation,
  createCompanionPairingSession:
    companionLifecycle.createCompanionPairingSession,
  desktopSession,
  enqueueProjectSwitch,
  enqueueWorkspaceSwitch,
  getBrowserPane: () => browserPane,
  getCodePagePreview: () => codePagePreview,
  getChromeBridge,
  getCompanionServer: () => companionLifecycle.getCompanionServer(),
  getCompanionStatusView: companionLifecycle.getCompanionStatusView,
  getDeveloperRuntime: () => developerRuntime,
  getFounderRuntime: () => founderRuntime,
  getGoogleRuntime: () => googleRuntime,
  getMicrosoftRuntime: () => microsoftRuntime,
  getPrimaryWindow: () => primaryWindow,
  getProactiveHeartbeat: () => proactiveHeartbeat,
  getWorkspaceRuntime: () => workspaceRuntime,
  highRiskAlwaysAllowSet: HIGH_RISK_ALWAYS_ALLOW_SET,
  isCurrentSession,
  isEmergencyStopShortcutRegistered: () => emergencyStopShortcutRegistered,
  launchFounderChatOperation: chatOperations.launchFounderChatOperation,
  notifyDesktopConversationsChanged,
  openSecureKeyEntry,
  requireCollabHost,
  requireCompanionAuthStore: companionLifecycle.requireCompanionAuthStore,
  requireDeveloperRuntime,
  requireFounderRuntime,
  requireGoogleRuntime,
  requireMicrosoftRuntime,
  requireNativeConfirmation,
  requirePrivateVault,
  requireProactiveHeartbeat,
  requireQuickCaptureManager,
  requireScheduledTaskRuntime,
  requireSkillsStudio,
  requireVoiceRuntime,
  requireWorkspaceRuntime,
  secureHandle,
  secureHandleQuickCapture,
  secureHandleWithEvent,
  syncCompanionLifecycle: companionLifecycle.syncCompanionLifecycle,
  trackWorkspaceOperation,
};

if (isStoreCopy()) {
  applyStoreFolders({
    appPath: app.getAppPath(),
    setPath: (name, path) => app.setPath(name, path),
  });
}

// A test copy (started by Teyrin so it can look at and click through its own
// screens) gets its own fixed profile before anything reads the profile
// folder, so it never sees the owner's keys, chats or grants and has its own
// single-instance lock.
const runningAsTestCopy = isTestCopyLaunch(process.argv);
if (runningAsTestCopy) {
  app.setPath("userData", testCopyUserDataDir(app.getPath("userData")));
  // Its throwaway profile holds no owner secrets, so it never touches the
  // owner's keychain: no macOS keychain prompt, no access to Teyrin's key.
  app.commandLine.appendSwitch("use-mock-keychain");
}
// Test runs hold nothing of the owner's, so on Linux they may use Chromium's
// built-in key. An installed copy never can.
const usesTestEncryption =
  runningAsTestCopy ||
  (!app.isPackaged && app.commandLine.hasSwitch("use-mock-keychain"));
if (process.platform === "linux") {
  const store = usesTestEncryption
    ? "basic"
    : linuxPasswordStore(process.env["XDG_CURRENT_DESKTOP"]);
  if (store && !app.commandLine.hasSwitch("password-store")) {
    app.commandLine.appendSwitch("password-store", store);
  }
}

registerFileViewScheme(protocol);

const ownsDesktopInstance = establishSingleInstance({
  focusPrimaryWindow: () => {
    showOrCreatePrimaryWindow();
  },
  onSecondInstance: (listener) => {
    app.on("second-instance", () => listener());
  },
  quit: () => app.quit(),
  requestLock: () => app.requestSingleInstanceLock(),
});

function showOrCreatePrimaryWindow(): void {
  if (!primaryWindow || primaryWindow.isDestroyed()) {
    createWindow();
    return;
  }
  presentPrimaryWindowMaximized(primaryWindow);
}

function loadTrayIcon(): Electron.NativeImage {
  for (const candidate of resolveTrayIconAssetCandidates()) {
    const assetPath = join(__dirname, "..", "..", "assets", candidate.fileName);
    const image = nativeImage.createFromPath(assetPath);
    if (image.isEmpty()) continue;
    if (candidate.isTemplate) {
      image.setTemplateImage(true);
    }
    return candidate.resize16 ? image.resize({ height: 16, width: 16 }) : image;
  }
  return nativeImage.createEmpty();
}

function syncLoginItemSetting(startWithWindows: boolean): void {
  const settings = resolveLoginItemSettings({
    execPath: process.execPath,
    isPackaged: app.isPackaged,
    isStoreCopy: isStoreCopy(),
    isTestCopy: runningAsTestCopy,
    startWithWindows,
  });
  if (!settings) return;
  if (process.platform === "linux") {
    void syncLinuxAutostart({
      configDir: app.getPath("appData"),
      enabled: startWithWindows,
      execPath: process.execPath,
    }).catch(() => undefined);
    return;
  }
  try {
    app.setLoginItemSettings(settings);
  } catch {
    // Ignore login-item errors if OS policy blocks startup entries.
  }
}

function syncDesktopTray(config?: {
  readonly enabled: boolean;
  readonly runInTray: boolean;
}): void {
  const effectiveConfig = config ??
    founderRuntime?.getCompanionConfig() ?? {
      enabled: false,
      runInTray: false,
    };
  const proactiveState = proactiveHeartbeat?.getState();
  const proactiveEnabled = Boolean(proactiveState?.config.enabled);
  const proactivePaused = Boolean(proactiveState?.config.paused);
  const proactiveUnreadCount = proactiveState?.unreadCount ?? 0;
  const shouldKeepTray =
    effectiveConfig.runInTray && (effectiveConfig.enabled || proactiveEnabled);
  if (!shouldKeepTray) {
    if (
      primaryWindow &&
      !primaryWindow.isDestroyed() &&
      !primaryWindow.isVisible()
    ) {
      presentPrimaryWindowMaximized(primaryWindow);
    }
    desktopTray?.destroy();
    desktopTray = undefined;
    return;
  }
  if (!desktopTray || desktopTray.isDestroyed()) {
    desktopTray = new Tray(loadTrayIcon());
    if (process.platform !== "darwin") {
      desktopTray.on("click", () => showOrCreatePrimaryWindow());
      desktopTray.on("double-click", () => showOrCreatePrimaryWindow());
    }
  }
  const companionServer = companionLifecycle.getCompanionServer();
  const summary = formatTrayStatusSummary({
    companionEnabled: effectiveConfig.enabled,
    connectedClients: companionServer?.connectedClientCount ?? 0,
    proactiveHeartbeatEnabled: proactiveEnabled,
    proactiveHeartbeatPaused: proactivePaused,
    proactiveUnreadCount,
    running: companionServer?.isRunning ?? false,
  });
  desktopTray.setToolTip(summary.tooltip);
  desktopTray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "Open Teyrin",
        click: () => showOrCreatePrimaryWindow(),
      },
      {
        enabled: false,
        label: summary.statusLabel,
      },
      ...(proactiveHeartbeat
        ? [
            {
              label: proactivePaused
                ? "Resume Proactive Heartbeat"
                : "Pause Proactive Heartbeat",
              click: () => {
                try {
                  proactiveHeartbeat?.setPaused(!proactivePaused);
                } catch {
                  // Ignore tray toggle errors if shutting down.
                }
              },
            },
          ]
        : []),
      { type: "separator" },
      {
        label: "Quit Teyrin",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

/** Shown only while the one-time storage migration runs at startup. */
function showStorageSplash(): BrowserWindow {
  const window = new BrowserWindow({
    height: 170,
    maximizable: false,
    minimizable: false,
    resizable: false,
    title: "Teyrin",
    width: 440,
    webPreferences: {
      contextIsolation: true,
      devTools: false,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.setMenu(null);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  const page = [
    '<!doctype html><meta charset="utf-8"><title>Teyrin</title>',
    '<body style="color-scheme:light dark;background:Canvas;color:CanvasText;font:14px system-ui,sans-serif;margin:24px">',
    "<p><strong>Tidying up Teyrin's storage</strong></p>",
    "<p>This happens once and usually takes under a minute. The original files are kept as a backup.</p>",
    "</body>",
  ].join("");
  void window.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(page)}`,
  );
  return window;
}

function createWindow(options?: {
  readonly startHidden?: boolean;
}): BrowserWindow {
  let initialPreference: "dark" | "light" | "system";
  try {
    initialPreference =
      founderRuntime?.getAppearanceState().preference ?? "system";
  } catch {
    initialPreference = "system";
  }
  activeTitleBarThemePreference = initialPreference;
  nativeTheme.themeSource = initialPreference;
  const initialTheme = resolveTitleBarTheme(initialPreference);
  const isWindows = process.platform === "win32";
  const isLinux = process.platform === "linux";

  const window = new BrowserWindow({
    ...(isWindows
      ? {
          autoHideMenuBar: true,
          titleBarOverlay: titleBarOverlayForTheme(initialTheme),
          titleBarStyle: "hidden" as const,
        }
      : {}),
    ...(isLinux ? { autoHideMenuBar: true } : {}),
    // Traffic lights sit in the sidebar, so there is no separate title strip.
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 18, y: 17 },
        }
      : {}),
    backgroundColor: initialTheme === "dark" ? WINDOW_BG_DARK : WINDOW_BG_LIGHT,
    minHeight: 680,
    minWidth: 960,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, "preload.js"),
      sandbox: true,
      webSecurity: true,
    },
  });

  if (isWindows || isLinux) {
    window.setMenuBarVisibility(false);
  }
  window.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || isQuitting) return;
    recordAppCrash(
      "window",
      `Window process ${details.reason} (code ${details.exitCode})`,
    );
    if (mayReloadWindow()) {
      window.webContents.reload();
      return;
    }
    void dialog
      .showMessageBox(window, {
        buttons: ["Reload", "Quit"],
        cancelId: 0,
        defaultId: 0,
        detail:
          "Your chats are saved. A record of what went wrong is on this computer, under Settings → About.",
        message: "Teyrin's window keeps closing unexpectedly.",
        type: "warning",
      })
      .then(({ response }) =>
        response === 1 ? app.quit() : window.webContents.reload(),
      )
      .catch(() => undefined);
  });
  if (!nativeThemeListenerAttached) {
    nativeThemeListenerAttached = true;
    nativeTheme.on("updated", () => {
      if (activeTitleBarThemePreference === "system") {
        applyPrimaryWindowTitleBarTheme({ preference: "system" });
      }
    });
  }

  // Maximised on open. The shell is a workspace with a sidebar, a task canvas
  // and an inspector, and the default restored size left all three cramped
  // before a person had done anything. Maximising before showing avoids the
  // visible resize a maximise-after-show produces.
  if (!options?.startHidden) {
    whenReadyToPresent(window, () => presentPrimaryWindowMaximized(window));
  }
  if (runningAsTestCopy) {
    // Says "Test copy" wherever the window's title shows (and to computer
    // control), so it is never mistaken for the owner's Teyrin.
    window.setTitle(testCopyWindowTitle(window.getTitle()));
    window.on("page-title-updated", (event, title) => {
      event.preventDefault();
      window.setTitle(testCopyWindowTitle(title));
    });
    if (process.platform === "darwin") app.dock?.setBadge("TEST");
  }
  window.on("close", (event) => {
    if (isQuitting || resourcesCleanedUp) return;
    let config;
    try {
      config = founderRuntime?.getCompanionConfig();
    } catch {
      return;
    }
    if (
      config &&
      shouldHideToTrayOnClose({
        companionEnabled: config.enabled,
        isQuitting,
        proactiveHeartbeatEnabled: Boolean(
          proactiveHeartbeat?.getState().config.enabled,
        ),
        runInTray: config.runInTray,
      })
    ) {
      event.preventDefault();
      window.hide();
      syncDesktopTray(config);
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });
  window.webContents.on("context-menu", (_event, params) => {
    const template = buildSafeContextMenuTemplate(
      {
        editable: params.isEditable,
        linkUrl: params.linkURL,
        selectionText: params.selectionText,
      },
      (url) => {
        void shell.openExternal(url).catch(() => undefined);
      },
    );
    if (template.length) Menu.buildFromTemplate(template).popup({ window });
  });

  const developmentUrl = app.isPackaged
    ? undefined
    : approvedDevelopmentUrl(process.env["VITE_DEV_SERVER_URL"]);
  if (developmentUrl) {
    void window.loadURL(developmentUrl);
  } else {
    void window.loadFile(join(__dirname, "..", "renderer", "index.html"));
  }
  primaryWindow = window;
  return window;
}

function openSecureKeyEntry(
  request: SecureKeyEntryRequest,
  configure: (apiKey: string) => Promise<unknown>,
): Promise<unknown> {
  if (secureKeyEntry && !secureKeyEntry.settled) {
    throw new Error(
      "Finish or close the existing secure key-entry window first.",
    );
  }
  const window = new BrowserWindow({
    autoHideMenuBar: true,
    height:
      348 +
      (request.confirmValue ? 72 : 0) +
      (request.resource || request.configuration ? 44 : 0),
    modal: true,
    parent: primaryWindow,
    resizable: false,
    show: false,
    title: `Teyrin — ${request.label}`,
    width: 480,
    webPreferences: {
      contextIsolation: true,
      devTools: false,
      nodeIntegration: false,
      preload: join(__dirname, "secure-key-preload.js"),
      sandbox: true,
      webSecurity: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("before-input-event", (event, input) => {
    if (input.control && input.shift && input.key.toLowerCase() === "i") {
      event.preventDefault();
    }
  });

  const flow = new Promise<unknown>((resolve, reject) => {
    secureKeyEntry = {
      configure,
      label: request.label,
      request,
      reject,
      resolve,
      settled: false,
      window,
    };
  });
  whenReadyToPresent(window, () => {
    if (window.isDestroyed()) return;
    window.show();
    window.focus();
  });
  window.webContents.once("did-fail-load", () => {
    if (!secureKeyEntry || secureKeyEntry.window !== window) return;
    secureKeyEntry.settled = true;
    secureKeyEntry.reject(new Error("Secure key entry could not be opened."));
    window.close();
  });
  window.once("closed", () => {
    if (!secureKeyEntry || secureKeyEntry.window !== window) return;
    if (!secureKeyEntry.settled) {
      secureKeyEntry.settled = true;
      secureKeyEntry.reject(new Error("Secure key entry was cancelled."));
    }
    secureKeyEntry = undefined;
  });
  void window.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(
      createSecureKeyEntryMarkup(request),
    )}`,
  );
  return flow;
}

function registerSecureKeyEntryIpc(): void {
  ipcMain.handle(
    "teyrin:secure-key-entry:submit",
    async (event, value: unknown) => {
      const active = secureKeyEntry;
      if (
        !active ||
        active.settled ||
        active.window.isDestroyed() ||
        event.sender.id !== active.window.webContents.id ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        throw new Error("This secure key-entry window is no longer active.");
      }
      const apiKey = assertSecureKeyEntrySecret(active.request, value);
      const destination = active.request.configuration;
      const resource = active.request.resource;
      if (!active.request.deferConfirmation)
        await requireNativeConfirmation(
          active.request.heading ?? `Save ${active.label} key`,
          active.request.confirmation
            ? active.request.confirmation
            : destination
              ? `Save the entered ${active.label} API key for ${destination.host}${destination.path} using model ${destination.model}? This exact destination is approved for this key and the key is never shown in the main Teyrin window.`
              : resource
                ? `Save the entered ${active.label} key and allow this workspace to read ${resource.label} ${resource.identifier}? This exact resource will be granted and synced read-only. The key is never shown in the main Teyrin window.`
                : `Save the entered ${active.label} API key in encrypted secure storage? It is never shown in the main Teyrin window.`,
        );
      if (
        secureKeyEntry !== active ||
        active.settled ||
        active.window.isDestroyed()
      ) {
        throw new Error("This secure key-entry window is no longer active.");
      }
      const result = await active.configure(apiKey);
      active.settled = true;
      active.resolve(result);
      active.window.close();
      return { saved: true };
    },
  );
}

function registerWave2MainIpc(): void {
  const openFounderStateRepository =
    async (): Promise<FounderStateRepository> => {
      const { FounderStateRepository } = await import("@teyrin/founder-state");
      return new FounderStateRepository(
        requireFounderRuntime().getLocalState(),
        requireWorkspaceRuntime().activeScope(),
      );
    };
  secureHandle(
    "teyrin:models:workforce-policy:get",
    "preferences.write",
    async () => {
      const founderState = await openFounderStateRepository();
      return founderState.loadWorkforcePolicy();
    },
  );
  secureHandle(
    "teyrin:models:workforce-policy:set",
    "preferences.write",
    async (input: unknown) => {
      const patch = requireRecord(input);
      const founderState = await openFounderStateRepository();
      return founderState.saveWorkforcePolicy(patch);
    },
  );
  secureHandle(
    "teyrin:preferences:regional:get",
    "preferences.write",
    async () => {
      const founderState = await openFounderStateRepository();
      return founderState.loadRegionalPreferences();
    },
  );
  secureHandle(
    "teyrin:preferences:regional:set",
    "preferences.write",
    async (input: unknown) => {
      const patch = requireRecord(input);
      const founderState = await openFounderStateRepository();
      const saved = founderState.saveRegionalPreferences(patch);
      const syncPromise = getCloudSyncRuntime();
      if (syncPromise) {
        void syncPromise
          .then(async (runtime) => {
            const syncStatus = await runtime.status();
            if (syncStatus.enabled) {
              return runtime.syncNow();
            }
            return undefined;
          })
          .catch(() => undefined);
      }
      return saved;
    },
  );
  secureHandle("teyrin:orchestrate:steer", "chat.stream", (input: unknown) => {
    const record = requireRecord(input);
    const workPackageId = requireIdentifier(
      record["workPackageId"],
      "workPackageId",
    );
    const note = requireText(record["note"], "note");
    return requireFounderRuntime().steerOrchestration(workPackageId, note);
  });
  secureHandle(
    "teyrin:window:set-titlebar-theme",
    "preferences.write",
    (input: unknown) => {
      const parsed = parseTitleBarThemeInput(input);
      return applyPrimaryWindowTitleBarTheme(parsed);
    },
  );
  secureHandle(
    "teyrin:artifacts:preview-pages",
    "action.read",
    (artifactIdOrPath: unknown) => listArtifactPreviewPages(artifactIdOrPath),
  );
  secureHandle("teyrin:mcp:tool-details", "action.read", (serverId: unknown) =>
    listMcpToolDetails(serverId),
  );
  secureHandle(
    "teyrin:memory:set-local-only",
    "memory.write",
    (inputOrMemoryId: unknown, maybeLocalOnly?: unknown) => {
      if (typeof inputOrMemoryId === "string") {
        if (typeof maybeLocalOnly !== "boolean") {
          throw new TypeError(
            "Memory localOnly input requires recordId and localOnly.",
          );
        }
        return requireFounderRuntime().setMemoryLocalOnly({
          localOnly: maybeLocalOnly,
          recordId: inputOrMemoryId,
        });
      }
      const record = requireRecord(inputOrMemoryId);
      const recordId =
        typeof record["recordId"] === "string"
          ? record["recordId"]
          : typeof record["memoryId"] === "string"
            ? record["memoryId"]
            : undefined;
      if (
        typeof recordId !== "string" ||
        !recordId.trim() ||
        typeof record["localOnly"] !== "boolean"
      ) {
        throw new TypeError(
          "Memory localOnly input requires recordId and localOnly.",
        );
      }
      return requireFounderRuntime().setMemoryLocalOnly({
        localOnly: record["localOnly"],
        recordId: recordId.trim(),
      });
    },
  );
  secureHandle("teyrin:quick-capture:status", "action.read", () => {
    const status = quickCaptureManager?.getStatus();
    if (!status) {
      const defaultHotkey =
        process.platform === "darwin" ? "Option+Space" : "Alt+Space";
      return {
        conflict: false,
        enabled: false,
        hotkey: defaultHotkey,
        registered: false,
        shortcut: defaultHotkey,
        windowVisible: false,
      };
    }
    return {
      ...status,
      hotkey: status.shortcut,
    };
  });
}

const DESKTOP_DOCUMENT_CSP =
  "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: https://upload.wikimedia.org https://thumb.wikimedia.org; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:*;";

const mayReloadWindow = createReloadLimit();

function recordAppCrash(
  kind: Parameters<typeof recordCrash>[1],
  cause: unknown,
): void {
  recordCrash(app.getPath("userData"), kind, cause, app.getVersion());
}

if (ownsDesktopInstance) {
  // Crash records stay on this computer: nothing is uploaded.
  crashReporter.start({ uploadToServer: false });
  // A monitor only observes; Electron still handles the error as before.
  process.on("uncaughtExceptionMonitor", (error, origin) =>
    recordAppCrash(origin === "unhandledRejection" ? "promise" : "main", error),
  );
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection", reason);
    recordAppCrash("promise", reason);
  });
  if (process.platform === "linux") {
    app.on("web-contents-created", (_event, contents) =>
      guardPageFromControlInput(contents),
    );
  }
  app.on("child-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || details.reason === "killed") return;
    recordAppCrash(
      "helper",
      `${details.type} process ${details.reason} (code ${details.exitCode})`,
    );
  });
  void app.whenReady().then(async () => {
    if (process.platform === "linux") {
      if (usesTestEncryption) {
        safeStorage.setUsePlainTextEncryption(true);
      } else if (
        lacksLinuxKeyring({
          backend: safeStorage.getSelectedStorageBackend(),
          encryptionAvailable: safeStorage.isEncryptionAvailable(),
        })
      ) {
        dialog.showErrorBox(
          LINUX_KEYRING_MESSAGE.title,
          LINUX_KEYRING_MESSAGE.detail,
        );
        app.exit(1);
        return;
      }
    }
    hydrateMacOsProcessPath();
    // A hard crash of a previous session can leave a detached verification
    // command running inside a worktree. Sweep it before any new run starts.
    void sweepOrphanedVerifierProcesses();
    if (app.isPackaged) {
      void refreshChromeExtension(
        chromeExtensionPlaces({
          development: "",
          home: app.getPath("home"),
          packaged: true,
          platform: process.platform,
          resources: process.resourcesPath,
        }),
      );
    }
    const devServerOrigin = app.isPackaged
      ? undefined
      : approvedDevelopmentUrl(process.env["VITE_DEV_SERVER_URL"]);
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const isAppDocument =
        (details.resourceType === "mainFrame" ||
          details.resourceType === "subFrame") &&
        (details.url.startsWith("file://") ||
          (devServerOrigin !== undefined &&
            details.url.startsWith(devServerOrigin)));
      if (!isAppDocument) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }
      const nextHeaders: Record<string, string[]> = {
        ...details.responseHeaders,
        "Content-Security-Policy": [DESKTOP_DOCUMENT_CSP],
        "X-Frame-Options": ["DENY"],
      };
      callback({ responseHeaders: nextHeaders });
    });
    // Microphone access for Voice Mode: audio only, and only for the main
    // Teyrin window. Every other permission request is refused (clipboard
    // writes from the app itself are the one harmless exception).
    const packagedRendererUrl = pathToFileURL(
      join(__dirname, "..", "renderer", "index.html"),
    ).href;
    const isTrustedRendererUrl = (url: string | undefined): boolean => {
      if (!url) return false;
      if (
        url === packagedRendererUrl ||
        url.startsWith(`${packagedRendererUrl}?`) ||
        url.startsWith(`${packagedRendererUrl}#`)
      ) {
        return true;
      }
      return devServerOrigin !== undefined && url.startsWith(devServerOrigin);
    };
    session.defaultSession.setPermissionRequestHandler(
      (requestingContents, permission, callback, details) => {
        if (permission === "clipboard-sanitized-write") {
          callback(true);
          return;
        }
        if (
          permission !== "media" ||
          requestingContents.id !== primaryWindow?.webContents.id ||
          !isTrustedRendererUrl(details.requestingUrl)
        ) {
          callback(false);
          return;
        }
        const mediaTypes = (details as { mediaTypes?: readonly string[] })
          .mediaTypes;
        callback(
          Array.isArray(mediaTypes) &&
            mediaTypes.length > 0 &&
            mediaTypes.every((type) => type === "audio"),
        );
      },
    );
    session.defaultSession.setPermissionCheckHandler(
      (checkingContents, permission, requestingOrigin, details) => {
        if (permission === "clipboard-sanitized-write") return true;
        if (permission !== "media") return false;
        const mediaType = (details as { mediaType?: string }).mediaType;
        return (
          checkingContents !== null &&
          checkingContents.id === primaryWindow?.webContents.id &&
          isTrustedRendererUrl(requestingOrigin) &&
          (mediaType === undefined ||
            mediaType === "audio" ||
            mediaType === "unknown")
        );
      },
    );
    setChatDiagnosticsDirectory(join(app.getPath("userData"), "logs"));
    setStepTimingDirectory(join(app.getPath("userData"), "logs"));
    let storageSplash: BrowserWindow | undefined;
    try {
      // Before any store opens its database: the one-time bounded-storage
      // migration needs exclusive access.
      await prepareLocalStorage(app.getPath("userData"), {
        onMigrationStart: () => {
          storageSplash = showStorageSplash();
        },
      });
      workspaceRuntime = await DesktopWorkspaceRuntime.create(
        app.getPath("userData"),
      );
      const desktopSessionState = desktopSession.issue(
        workspaceRuntime.activeScope(),
        workspaceRuntime.activeEpoch(),
      );
      founderRuntime = await createFounderRuntime(
        app.getPath("userData"),
        desktopSessionState,
        workspaceRuntime.principalState(),
        workspaceRuntime.activeEpoch(),
        workspaceRuntime.activeProjectId(),
        {
          orchestratorKeepAwake,
          resolveSession: () => desktopSession.require("chat.stream"),
        },
      );
      await restartPrivateVault(desktopSessionState.scope);
      await restartCollabHost(desktopSessionState.scope);
      voiceRuntime = await createVoiceRuntime();
      microsoftRuntime = await MicrosoftDesktopRuntime.create(
        app.getPath("userData"),
        desktopSessionState.scope,
      );
      developerRuntime = await DeveloperDesktopRuntime.create(
        app.getPath("userData"),
        desktopSessionState.scope,
      );
      developerRuntime.start();
      const googleMethod = connectorSignIn("google");
      if (googleMethod.kind !== "browser" || !googleMethod.clientId) {
        throw new Error("Google browser sign-in is not configured.");
      }
      googleRuntime = await GoogleDesktopRuntime.create(
        app.getPath("userData"),
        desktopSessionState.scope,
        workspaceRuntime.principalState(),
        googleMethod.clientId,
      );
      scheduledTaskRuntime =
        await createScheduledTaskRuntime(desktopSessionState);
      scheduledTaskRuntime.start();
      skillsStudio = new SkillsStudioService({
        userDataDir: app.getPath("userData"),
      });
      quickCaptureManager = new QuickCaptureManager({
        focusMainWindow: () => showOrCreatePrimaryWindow(),
        onCapture: async (payload: QuickCapturePayloadV1) => {
          if (payload.mode === "memory") {
            await requireFounderRuntime().remember({
              scope: "user_private",
              text: payload.text,
            });
            if (
              primaryWindow &&
              !primaryWindow.isDestroyed() &&
              !primaryWindow.webContents.isDestroyed()
            ) {
              primaryWindow.webContents.send("teyrin:quick-capture:captured", {
                mode: "memory",
                text: payload.text,
              });
            }
            return;
          }
          showOrCreatePrimaryWindow();
          if (
            primaryWindow &&
            !primaryWindow.isDestroyed() &&
            !primaryWindow.webContents.isDestroyed()
          ) {
            primaryWindow.webContents.send("teyrin:quick-capture:captured", {
              mode: "ask",
              text: payload.text,
            });
          }
        },
        preloadPath: join(__dirname, "preload.js"),
        ...(devServerOrigin
          ? { rendererUrl: devServerOrigin }
          : {
              rendererFilePath: join(__dirname, "..", "renderer", "index.html"),
            }),
        userDataDir: app.getPath("userData"),
      });
      const triggerEmergencyControlStop = async (
        reason: string,
      ): Promise<void> => {
        for (const operation of [...activeChatOperations.values()]) {
          chatOperations.cancelChatOperation(operation);
        }
        approvalBroker.cancelAllPending();
        await Promise.allSettled([
          founderRuntime?.stopBrowserControl(reason),
          founderRuntime?.stopComputerControl(reason),
        ]);
      };
      controlStopOverlay?.dispose();
      emergencyStopShortcutRegistered = false;
      controlStopOverlay = new ControlStopOverlayV1({
        onStop: async (reason) => {
          await triggerEmergencyControlStop(reason);
        },
        shortcutRegistered: false,
        ...(usesControlStopPill() ? { createPill: createControlStopPill } : {}),
      });
      const disableGlobalShortcut =
        process.env["TEYRIN_DISABLE_GLOBAL_SHORTCUT"] === "1" ||
        process.env["PLAYWRIGHT_TEST"] === "1" ||
        process.env["TEYRIN_E2E"] === "1";
      if (!disableGlobalShortcut) {
        quickCaptureManager.start();
        try {
          // Wayland accepts the request and then never delivers the key.
          emergencyStopShortcutRegistered = !usesControlStopPill();
          const registered = globalShortcut.register(
            defaultControlStopAccelerator(),
            () => {
              const reason = "Emergency stop";
              if (controlStopOverlay) {
                void controlStopOverlay
                  .triggerStop(reason)
                  .catch(() => undefined);
              } else {
                void triggerEmergencyControlStop(reason).catch(() => undefined);
              }
            },
          );
          emergencyStopShortcutRegistered &&= registered;
        } catch {
          emergencyStopShortcutRegistered = false;
          // Non-fatal if OS rejects global shortcut.
        }
      }
      controlStopOverlay.setShortcutRegistered(emergencyStopShortcutRegistered);
      proactiveHeartbeat = await ProactiveHeartbeatService.create({
        collectors: buildProactiveCollectors({
          getDeveloperRuntime: () => developerRuntime,
          getFollowUpLedger: () => founderRuntime?.getFollowUpLedgerService(),
          getGoogleRuntime: () => googleRuntime,
          getMicrosoftRuntime: () => microsoftRuntime,
          getSkillLearning: () => founderRuntime?.getSkillLearningService(),
          getCommitmentScan: () =>
            founderRuntime?.scanCommitmentsDetailed() ?? {
              open: [],
              resolvedIds: [],
            },
          getOpenCommitments: () => founderRuntime?.scanOpenCommitments() ?? [],
        }),
        encryption: {
          available: () => safeStorage.isEncryptionAvailable(),
          decrypt: (encrypted) => safeStorage.decryptString(encrypted),
          encrypt: (plaintext) => safeStorage.encryptString(plaintext),
        },
        onInboxChanged: (state) => {
          if (
            primaryWindow &&
            !primaryWindow.isDestroyed() &&
            !primaryWindow.webContents.isDestroyed()
          ) {
            primaryWindow.webContents.send("teyrin:proactive:changed", state);
          }
          syncDesktopTray();
          companionLifecycle
            .getCompanionServer()
            ?.publishProactiveInboxChanged({
              ...(state.activeItems[0]?.id
                ? { latestItemId: state.activeItems[0].id }
                : {}),
              unreadCount: state.unreadCount,
            });
        },
        scope: desktopSessionState.scope,
        userDataDirectory: app.getPath("userData"),
      });
      if (process.env["TEYRIN_DISABLE_PROACTIVE_TIMER"] !== "1") {
        proactiveHeartbeat.start();
      }
      founderRuntime?.attachPersistentAgentsDependencies({
        getActiveScheduleCount: () =>
          scheduledTaskRuntime?.list().filter((s) => s.status === "active")
            .length ?? 0,
        getPendingApprovalCount: () => approvalBroker.listPending().length,
        getProactiveState: () => proactiveHeartbeat?.getState(),
        getProjectNames: () => {
          const map: Record<string, string> = {};
          for (const project of workspaceRuntime?.projectCatalogue().projects ??
            []) {
            if (project.status !== "archived") {
              map[project.id] = project.name;
            }
          }
          return map;
        },
        getScheduler: () => scheduledTaskRuntime?.getRepository(),
        getServices: () =>
          connectedServices({
            ...(developerRuntime ? { developer: developerRuntime } : {}),
            ...(googleRuntime ? { google: googleRuntime } : {}),
            ...(microsoftRuntime ? { microsoft: microsoftRuntime } : {}),
          }),
        getSourceCoverage: () =>
          computeProactiveSourceCoverage({
            activeSpecialistCount:
              founderRuntime?.persistentAgents
                .list()
                .filter((a) => a.status === "active").length ?? 0,
            hasGoogleConnected: Boolean(googleRuntime?.liveAccount()),
            hasMicrosoftConnected: Boolean(microsoftRuntime?.liveAccount?.()),
            ...(proactiveHeartbeat?.getState()
              ? { proactiveState: proactiveHeartbeat.getState() }
              : {}),
          }),
        hasGoogleConnected: () => Boolean(googleRuntime?.liveAccount()),
        hasMicrosoftConnected: () => Boolean(microsoftRuntime?.liveAccount?.()),
      });
      await companionLifecycle.syncCompanionLifecycle();
      storageMaintenance = startStorageMaintenance(app.getPath("userData"));
    } catch (error) {
      try {
        proactiveHeartbeat?.close();
      } catch {
        // The original startup error remains authoritative.
      }
      proactiveHeartbeat = undefined;
      try {
        quickCaptureManager?.dispose();
      } catch {
        // The original startup error remains authoritative.
      }
      quickCaptureManager = undefined;
      try {
        controlStopOverlay?.dispose();
      } catch {
        // The original startup error remains authoritative.
      }
      controlStopOverlay = undefined;
      skillsStudio = undefined;
      try {
        scheduledTaskRuntime?.close();
      } catch {
        // The original startup error remains authoritative.
      }
      scheduledTaskRuntime = undefined;
      founderRuntime?.attachScheduleCreator(undefined);
      founderRuntime?.attachPersistentAgentsDependencies(undefined);
      try {
        founderRuntime?.close();
      } catch {
        // The original startup error remains authoritative.
      }
      founderRuntime = undefined;
      closePrivateVault();
      closeCollabHost();
      voiceRuntime = undefined;
      try {
        microsoftRuntime?.close();
      } catch {
        // The original startup error remains authoritative.
      }
      microsoftRuntime = undefined;
      try {
        developerRuntime?.close();
      } catch {
        // The original startup error remains authoritative.
      }
      developerRuntime = undefined;
      try {
        googleRuntime?.close();
      } catch {
        // The original startup error remains authoritative.
      }
      googleRuntime = undefined;
      const runtimeError =
        error instanceof Error
          ? error
          : new Error("Local state runtime is unavailable.");
      workspaceRuntimeError = runtimeError;
      founderRuntimeError = runtimeError;
      microsoftRuntimeError = runtimeError;
      developerRuntimeError = runtimeError;
      googleRuntimeError = runtimeError;
      scheduledTaskRuntimeError = runtimeError;
      proactiveHeartbeatError = runtimeError;
      // Otherwise the window opens and nothing in it works, with no reason.
      dialog.showErrorBox(
        "Teyrin can't open your saved work",
        /decrypt/iu.test(runtimeError.message)
          ? `This computer no longer has the key that locks your chats and settings. ${process.platform === "linux" ? "That happens when the keyring is reset, often after a password change." : "That happens when the saved passwords on this computer are reset or were not allowed to open."}\n\nNothing has been deleted. Unlock or restore them, then open Teyrin again, or write to hello@teyrin.app.`
          : `Nothing has been deleted. Close Teyrin and open it again. If this comes back, write to hello@teyrin.app with these words:\n\n${runtimeError.message.slice(0, 300)}`,
      );
    }
    registerMicrosoftIpc(mainIpcContext);
    registerDeveloperIpc(mainIpcContext);
    registerGoogleIpc(mainIpcContext);
    registerModelCatalogueIpc(mainIpcContext);
    registerConnectorCatalogueIpc(mainIpcContext);
    registerMcpAndPersonalConnectorsIpc(mainIpcContext);
    registerCodeAndOrchestrateIpc(mainIpcContext);
    registerBuildReleaseIpc(mainIpcContext);
    registerAppUpdateIpc(mainIpcContext);
    registerSubscriptionIpc(mainIpcContext);
    registerCloudSyncIpc(mainIpcContext);
    registerChatAndFilesIpc(mainIpcContext);
    registerSettingsAndMemoryIpc(mainIpcContext);
    registerPersistentAgentsIpc(mainIpcContext);
    registerWave2MainIpc();
    registerSecureKeyEntryIpc();
    const companionConfig = founderRuntime?.getCompanionConfig();
    const startHidden =
      startedInBackground &&
      Boolean(companionConfig?.enabled && companionConfig.runInTray);
    createWindow({ startHidden });
    // Only after the main window exists: closing the last window quits unless tray mode is on.
    storageSplash?.destroy();
    app.on("activate", () => {
      showOrCreatePrimaryWindow();
    });
  });

  function shutdownDesktopResources(): void {
    if (resourcesCleanedUp) return;
    resourcesCleanedUp = true;
    quickCaptureManager?.dispose();
    quickCaptureManager = undefined;
    controlStopOverlay?.setShortcutRegistered(false);
    controlStopOverlay?.dispose();
    controlStopOverlay = undefined;
    if (emergencyStopShortcutRegistered) {
      emergencyStopShortcutRegistered = false;
      try {
        globalShortcut.unregister(defaultControlStopAccelerator());
      } catch {
        // Ignore shortcut cleanup errors on exit.
      }
    }
    proactiveHeartbeat?.close();
    proactiveHeartbeat = undefined;
    founderRuntime?.disposeCodeTerminals();
    codePagePreview.close();
    approvalBroker.cancelAllPending();
    companionLifecycle.stopCompanionServerInBackground();
    desktopTray?.destroy();
    desktopTray = undefined;
    storageMaintenance?.stop();
    desktopSession.revoke();
    scheduledTaskRuntime?.close();
    closePrivateVault();
    closeCollabHost();
    voiceRuntime = undefined;
    founderRuntime?.close();
    void orchestratorKeepAwake.releaseAll?.();
    microsoftRuntime?.close();
    developerRuntime?.close();
    googleRuntime?.close();
    workspaceRuntime?.close();
  }

  app.on("before-quit", () => {
    isQuitting = true;
    shutdownDesktopResources();
  });

  app.on("window-all-closed", () => {
    let companionEnabled = false;
    let runInTray = false;
    let proactiveHeartbeatEnabled = false;
    if (!isQuitting && !resourcesCleanedUp) {
      try {
        const config = founderRuntime?.getCompanionConfig();
        if (config) {
          companionEnabled = config.enabled;
          runInTray = config.runInTray;
          proactiveHeartbeatEnabled = Boolean(
            proactiveHeartbeat?.getState().config.enabled,
          );
        }
      } catch {
        // Runtime already closed; fall back to default flags.
      }
    }
    const lifecycle = shouldShutdownOnWindowAllClosed({
      companionEnabled,
      isQuitting,
      proactiveHeartbeatEnabled,
      resourcesCleanedUp,
      runInTray,
    });
    if (lifecycle.shouldShutdown) {
      shutdownDesktopResources();
    }
    if (lifecycle.shouldQuit) {
      app.quit();
    }
  });
}

function secureHandle(
  channel: string,
  capability: ControlPlaneCapabilityV2,
  handler: (...arguments_: unknown[]) => unknown,
): void {
  ipcMain.handle(channel, (event, ...arguments_: unknown[]) => {
    assertTrustedIpcSender(event);
    desktopSession.require(capability);
    assertProjectOperationAvailable(capability);
    const result = handler(...arguments_);
    return capability.startsWith("microsoft.") ||
      capability.startsWith("developer.") ||
      capability.startsWith("schedule.") ||
      capability === "artifact.create"
      ? trackWorkspaceOperation(result)
      : result;
  });
}

function secureHandleWithEvent(
  channel: string,
  capability: ControlPlaneCapabilityV2,
  handler: (event: IpcMainInvokeEvent, ...arguments_: unknown[]) => unknown,
): void {
  ipcMain.handle(channel, (event, ...arguments_: unknown[]) => {
    assertTrustedIpcSender(event);
    desktopSession.require(capability);
    assertProjectOperationAvailable(capability);
    return handler(event, ...arguments_);
  });
}

function secureHandleQuickCapture(
  channel: string,
  capability: ControlPlaneCapabilityV2,
  handler: (event: IpcMainInvokeEvent, ...arguments_: unknown[]) => unknown,
): void {
  ipcMain.handle(channel, (event, ...arguments_: unknown[]) => {
    assertTrustedQuickCaptureOrPrimarySender(event);
    desktopSession.require(capability);
    assertProjectOperationAvailable(capability);
    return handler(event, ...arguments_);
  });
}

function assertTrustedIpcSender(event: IpcMainInvokeEvent): void {
  const packagedPath = join(__dirname, "..", "renderer", "index.html");
  if (
    !isTrustedIpcSender(event, {
      developmentUrl: process.env["VITE_DEV_SERVER_URL"],
      expectedPackagedUrl: pathToFileURL(packagedPath).href,
      expectedWebContentsId: primaryWindow?.webContents.id,
      packaged: app.isPackaged,
    })
  ) {
    throw new Error("IPC invocation is not from the trusted main frame.");
  }
}

function assertTrustedQuickCaptureOrPrimarySender(
  event: IpcMainInvokeEvent,
): void {
  const packagedPath = join(__dirname, "..", "renderer", "index.html");
  const packagedUrl = pathToFileURL(packagedPath).href;
  const devUrl = approvedDevelopmentUrl(process.env["VITE_DEV_SERVER_URL"]);
  if (
    isTrustedIpcSender(event, {
      developmentUrl: process.env["VITE_DEV_SERVER_URL"],
      expectedPackagedUrl: packagedUrl,
      expectedWebContentsId: primaryWindow?.webContents.id,
      packaged: app.isPackaged,
    })
  ) {
    return;
  }
  const qcWebContentsId = quickCaptureManager?.getWindowWebContentsId();
  const expectedQcUrl =
    !app.isPackaged && devUrl
      ? buildQuickCaptureRendererUrl(devUrl)
      : `${new URL(packagedUrl).href}?view=quick-capture`;
  if (
    qcWebContentsId !== undefined &&
    event.sender.id === qcWebContentsId &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame.url === expectedQcUrl
  ) {
    return;
  }
  throw new Error("IPC invocation is not from the trusted main frame.");
}

function requireSkillsStudio(): SkillsStudioService {
  if (skillsStudio) return skillsStudio;
  skillsStudio = new SkillsStudioService({
    userDataDir: app.getPath("userData"),
  });
  return skillsStudio;
}

function requireQuickCaptureManager(): QuickCaptureManager {
  if (quickCaptureManager) return quickCaptureManager;
  throw new Error("Quick capture is unavailable.");
}

function requireProactiveHeartbeat(): ProactiveHeartbeatService {
  if (proactiveHeartbeat) return proactiveHeartbeat;
  throw (
    proactiveHeartbeatError ??
    new Error("Proactive heartbeat service is unavailable.")
  );
}

async function requireNativeConfirmation(
  title: string,
  message: string,
): Promise<void> {
  const window = primaryWindow;
  if (!window) throw new Error("The trusted desktop window is unavailable.");
  const result = await dialog.showMessageBox(window, {
    buttons: ["Continue", "Cancel"],
    cancelId: 1,
    defaultId: 1,
    detail: message,
    message: title,
    noLink: true,
    title: "Teyrin · " + title,
    type: "warning",
  });
  if (result.response !== 0) throw new Error("Confirmation was cancelled.");
}

function requireMicrosoftRuntime(): MicrosoftDesktopRuntime {
  if (microsoftRuntime) return microsoftRuntime;
  throw microsoftRuntimeError ?? new Error("Microsoft runtime is unavailable.");
}

async function createFounderRuntime(
  ...args: Parameters<typeof FounderDesktopRuntime.create>
): Promise<FounderDesktopRuntime> {
  const runtime = await FounderDesktopRuntime.create(...args);
  runtime.onOrchestrationGoalChanged((event) => {
    const window = primaryWindow;
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send("teyrin:orchestrate:goal-changed", event);
    }
  });
  runtime.setProjectNameResolver(
    (projectId) =>
      workspaceRuntime
        ?.projectCatalogue()
        .projects.find((project) => project.id === projectId)?.name,
  );
  runtime.setMemoryEventCallbacks({
    onMemoryNotice: (notice) => {
      const window = primaryWindow;
      if (
        window &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        window.webContents.send("teyrin:memory:notice", notice);
      }
    },
  });
  runtime.setMobilePushNotifier(({ kind, targetId }) => {
    notifyMobilePushWakeBestEffort(kind, targetId);
  });
  runtime.setBrowsers({ chrome: getChromeBridge(), pane: browserPane });
  runtime.setPlanModels(await openSubscription());
  // Every runtime, not just the first, so Stop still shows after switching
  // project or workspace.
  runtime.onBrowserControlStatus((status) => {
    controlStopOverlay?.setControllerActive("browser", status.active);
    if (
      primaryWindow &&
      !primaryWindow.isDestroyed() &&
      !primaryWindow.webContents.isDestroyed()
    ) {
      primaryWindow.webContents.send("teyrin:browser-control:status", {
        ...status,
        hotkey: emergencyStopShortcutRegistered
          ? defaultControlStopHotkeyLabel()
          : "Esc in Teyrin",
        shortcutRegistered: emergencyStopShortcutRegistered,
      });
    }
  });
  runtime.onComputerControlStatus((status) => {
    controlStopOverlay?.setControllerActive("computer", status.active);
  });
  runtime.onCodeChanged((workspaceId) =>
    primaryWindow?.webContents.send("teyrin:code:changed", { workspaceId }),
  );
  runtime.onCodeProgress((event) =>
    primaryWindow?.webContents.send("teyrin:code:progress", event),
  );
  runtime.onCodeTerminalOutput((event) =>
    primaryWindow?.webContents.send("teyrin:code:terminal-output", event),
  );
  runtime.setCodeGitHubTokenProvider(async (operation, signal) => {
    const github = (
      await connectedServices({
        ...(developerRuntime ? { developer: developerRuntime } : {}),
      })
    ).github;
    if (!github?.withGitToken) {
      throw new Error("GitHub account is not connected.");
    }
    return github.withGitToken(operation, signal);
  });
  return runtime;
}

function requireWorkspaceRuntime(): DesktopWorkspaceRuntime {
  if (workspaceRuntime) return workspaceRuntime;
  throw workspaceRuntimeError ?? new Error("Workspace runtime is unavailable.");
}

function isCurrentSession(sessionId: string): boolean {
  try {
    return desktopSession.require("chat.stream").sessionId === sessionId;
  } catch {
    return false;
  }
}

function enqueueWorkspaceSwitch(
  request: WorkspaceMutationRequestV1,
): Promise<unknown> {
  const pending = workspaceSwitch.then(() => switchWorkspace(request));
  workspaceSwitch = pending.catch(() => undefined);
  return pending;
}

function enqueueProjectSwitch(mutate: () => unknown): Promise<unknown> {
  const pending = projectSwitch.then(() => switchProject(mutate));
  projectSwitch = pending.catch(() => undefined);
  return pending;
}

async function switchProject(mutate: () => unknown): Promise<unknown> {
  if (projectSwitching)
    throw new Error("A project change is already in progress.");
  projectSwitching = true;
  try {
    const workspaces = requireWorkspaceRuntime();
    const previousProjectId = workspaces.activeProjectId();
    const existingRuntime = founderRuntime;

    if (existingRuntime) {
      const result = mutate();
      const changed = workspaces.projectCatalogue();
      if (changed.selectedProjectId === previousProjectId) return result;
      try {
        existingRuntime.switchActiveProject(changed.selectedProjectId ?? null);
        founderRuntimeError = undefined;
      } catch (error) {
        rollbackProjectSelection(workspaces, previousProjectId);
        existingRuntime.switchActiveProject(previousProjectId ?? null);
        throw error;
      }
      if (primaryWindow && !primaryWindow.webContents.isDestroyed()) {
        primaryWindow.webContents.send(
          "teyrin:project:changed",
          workspaces.projectCatalogue(),
        );
      }
      companionLifecycle.getCompanionServer()?.publishConversationsChanged();
      return result;
    }

    approvalBroker.cancelAllPending();
    for (const operation of activeChatOperations.values())
      chatOperations.cancelChatOperation(operation);
    const completions = [...activeChatCompletions.values()];
    if (completions.length) await Promise.all(completions);
    const scopedOperations = [...activeWorkspaceOperations];
    if (scopedOperations.length) await Promise.all(scopedOperations);

    const result = mutate();
    const changed = workspaces.projectCatalogue();
    if (changed.selectedProjectId === previousProjectId) return result;

    const sessionState = desktopSession.require("workspace.configure");
    try {
      founderRuntime = await createFounderRuntime(
        app.getPath("userData"),
        sessionState,
        workspaces.principalState(),
        workspaces.activeEpoch(),
        changed.selectedProjectId,
        {
          orchestratorKeepAwake,
          resolveSession: () => desktopSession.require("chat.stream"),
        },
      );
      founderRuntimeError = undefined;
    } catch (error) {
      rollbackProjectSelection(workspaces, previousProjectId);
      throw error;
    }
    if (primaryWindow && !primaryWindow.webContents.isDestroyed()) {
      primaryWindow.webContents.send(
        "teyrin:project:changed",
        workspaces.projectCatalogue(),
      );
    }
    companionLifecycle.getCompanionServer()?.publishConversationsChanged();
    return result;
  } finally {
    projectSwitching = false;
  }
}

function assertProjectOperationAvailable(
  capability: ControlPlaneCapabilityV2,
): void {
  if (!projectSwitching) return;
  if (
    capability.startsWith("chat.") ||
    capability.startsWith("artifact.") ||
    capability.startsWith("memory.") ||
    capability.startsWith("workspace.") ||
    capability.startsWith("schedule.")
  )
    throw new Error("The active project is changing. Try again shortly.");
}

function rollbackProjectSelection(
  workspaces: DesktopWorkspaceRuntime,
  projectId: string | undefined,
): void {
  const catalogue = workspaces.projectCatalogue();
  const request = {
    expectedRevision: catalogue.revision,
    idempotencyKey: `project_rollback_${randomUUID()}`,
  };
  if (projectId) workspaces.selectProject({ ...request, projectId });
  else workspaces.selectProjectRoot(request);
}

async function switchWorkspace(
  request: WorkspaceMutationRequestV1,
): Promise<unknown> {
  const workspaces = requireWorkspaceRuntime();
  const current = workspaces.getCatalogue();
  if (request.expectedRevision !== current.revision) {
    throw new Error("Workspace catalogue changed. Refresh and try again.");
  }
  const target = current.workspaces.find(
    (workspace) => workspace.id === request.workspaceId,
  );
  if (!target || target.status !== "active") {
    throw new Error("The selected workspace is unavailable.");
  }
  if (target.id === current.activeSelection.workspaceId) {
    return {
      catalogueRevision: current.revision,
      workspace: workspaces.list().find((workspace) => workspace.selected),
    };
  }

  scheduledTaskRuntime?.quiesce();
  googleRuntime?.quiesce();
  approvalBroker.cancelAllPending();
  for (const operation of activeChatOperations.values())
    chatOperations.cancelChatOperation(operation);
  const completions = [...activeChatCompletions.values()];
  if (completions.length) await Promise.all(completions);
  const scopedOperations = [...activeWorkspaceOperations];
  if (scopedOperations.length) await Promise.all(scopedOperations);

  let result: ReturnType<DesktopWorkspaceRuntime["select"]>;
  try {
    result = await commitWorkspaceSwitch({
      restorePrevious: async (rollback) => {
        desktopSession.revoke();
        closePrivateVault();
        closeCollabHost();
        try {
          founderRuntime?.close();
        } finally {
          founderRuntime = undefined;
        }
        try {
          microsoftRuntime?.close();
        } finally {
          microsoftRuntime = undefined;
        }
        try {
          developerRuntime?.close();
        } finally {
          developerRuntime = undefined;
        }
        try {
          googleRuntime?.close();
        } finally {
          googleRuntime = undefined;
        }
        try {
          scheduledTaskRuntime?.close();
        } finally {
          scheduledTaskRuntime = undefined;
        }
        const restoredSession = desktopSession.issue(
          workspaces.activeScope(),
          workspaces.activeEpoch(),
        );
        founderRuntime = await createFounderRuntime(
          app.getPath("userData"),
          restoredSession,
          workspaces.principalState(),
          workspaces.activeEpoch(),
          workspaces.activeProjectId(),
          {
            orchestratorKeepAwake,
            resolveSession: () => desktopSession.require("chat.stream"),
          },
        );
        await restartPrivateVault(restoredSession.scope);
        await restartCollabHost(restoredSession.scope);
        microsoftRuntime = await MicrosoftDesktopRuntime.create(
          app.getPath("userData"),
          restoredSession.scope,
        );
        developerRuntime = await DeveloperDesktopRuntime.create(
          app.getPath("userData"),
          restoredSession.scope,
        );
        developerRuntime.start();
        const restoredGoogleMethod = connectorSignIn("google");
        if (
          restoredGoogleMethod.kind !== "browser" ||
          !restoredGoogleMethod.clientId
        ) {
          throw new Error("Google browser sign-in is not configured.");
        }
        googleRuntime = await GoogleDesktopRuntime.create(
          app.getPath("userData"),
          restoredSession.scope,
          workspaces.principalState(),
          restoredGoogleMethod.clientId,
        );
        scheduledTaskRuntime =
          await createScheduledTaskRuntime(restoredSession);
        scheduledTaskRuntime.start();
        founderRuntimeError = undefined;
        microsoftRuntimeError = undefined;
        developerRuntimeError = undefined;
        googleRuntimeError = undefined;
        scheduledTaskRuntimeError = undefined;
        if (primaryWindow && !primaryWindow.webContents.isDestroyed()) {
          primaryWindow.webContents.send("teyrin:workspace:changed", {
            catalogue: workspaces.safeCatalogue(),
            workspace: rollback.workspace,
          });
        }
      },
      rollbackSelection: (selection) =>
        workspaces.select({
          expectedRevision: selection.catalogueRevision,
          idempotencyKey: `workspace_rollback_${randomUUID()}`,
          workspaceId: current.activeSelection.workspaceId,
        }),
      selectTarget: () => workspaces.select(request),
      startSelected: async () => {
        const sessionState = desktopSession.issue(
          workspaces.activeScope(),
          workspaces.activeEpoch(),
        );
        founderRuntime = await createFounderRuntime(
          app.getPath("userData"),
          sessionState,
          workspaces.principalState(),
          workspaces.activeEpoch(),
          workspaces.activeProjectId(),
          {
            orchestratorKeepAwake,
            resolveSession: () => desktopSession.require("chat.stream"),
          },
        );
        await restartPrivateVault(sessionState.scope);
        await restartCollabHost(sessionState.scope);
        microsoftRuntime = await MicrosoftDesktopRuntime.create(
          app.getPath("userData"),
          sessionState.scope,
        );
        developerRuntime = await DeveloperDesktopRuntime.create(
          app.getPath("userData"),
          sessionState.scope,
        );
        developerRuntime.start();
        const selectedGoogleMethod = connectorSignIn("google");
        if (
          selectedGoogleMethod.kind !== "browser" ||
          !selectedGoogleMethod.clientId
        ) {
          throw new Error("Google browser sign-in is not configured.");
        }
        googleRuntime = await GoogleDesktopRuntime.create(
          app.getPath("userData"),
          sessionState.scope,
          workspaces.principalState(),
          selectedGoogleMethod.clientId,
        );
        scheduledTaskRuntime = await createScheduledTaskRuntime(sessionState);
        scheduledTaskRuntime.start();
        await companionLifecycle.syncCompanionLifecycle();
        founderRuntimeError = undefined;
        microsoftRuntimeError = undefined;
        developerRuntimeError = undefined;
        googleRuntimeError = undefined;
        scheduledTaskRuntimeError = undefined;
      },
      stopPrevious: () => {
        desktopSession.revoke();
        companionLifecycle.stopCompanionServerInBackground();
        const previousFounder = founderRuntime;
        closePrivateVault();
        closeCollabHost();
        const previousMicrosoft = microsoftRuntime;
        const previousDeveloper = developerRuntime;
        const previousGoogle = googleRuntime;
        const previousScheduledTasks = scheduledTaskRuntime;
        founderRuntime = undefined;
        microsoftRuntime = undefined;
        developerRuntime = undefined;
        googleRuntime = undefined;
        scheduledTaskRuntime = undefined;
        let closeError: unknown;
        try {
          previousScheduledTasks?.close();
        } catch (error) {
          closeError = error;
        }
        try {
          previousFounder?.close();
        } catch (error) {
          closeError ??= error;
        }
        try {
          previousMicrosoft?.close();
        } catch (error) {
          closeError ??= error;
        }
        try {
          previousDeveloper?.close();
        } catch (error) {
          closeError ??= error;
        }
        try {
          previousGoogle?.close();
        } catch (error) {
          closeError ??= error;
        }
        if (closeError) throw closeError;
      },
    });
  } catch (error) {
    const runtimeError =
      error instanceof Error
        ? error
        : new Error("The selected workspace could not be opened.");
    if (
      !founderRuntime ||
      !microsoftRuntime ||
      !developerRuntime ||
      !googleRuntime ||
      !scheduledTaskRuntime
    ) {
      founderRuntimeError = runtimeError;
      microsoftRuntimeError = runtimeError;
      developerRuntimeError = runtimeError;
      googleRuntimeError = runtimeError;
      scheduledTaskRuntimeError = runtimeError;
      desktopSession.revoke();
    }
    throw runtimeError;
  }
  if (primaryWindow && !primaryWindow.webContents.isDestroyed()) {
    primaryWindow.webContents.send("teyrin:workspace:changed", {
      catalogue: workspaces.safeCatalogue(),
      workspace: result.workspace,
    });
  }
  companionLifecycle.getCompanionServer()?.publishConversationsChanged();
  return result;
}

function trackWorkspaceOperation(result: unknown): unknown {
  if (!result || typeof (result as { then?: unknown }).then !== "function") {
    return result;
  }
  const operation = Promise.resolve(result);
  activeWorkspaceOperations.add(operation);
  void operation.then(
    () => activeWorkspaceOperations.delete(operation),
    () => activeWorkspaceOperations.delete(operation),
  );
  return operation;
}

function requireFounderRuntime(): FounderDesktopRuntime {
  if (founderRuntime) {
    // The runtime is rebuilt when the project changes; keep the same vault.
    if (privateVault && founderRuntime.getPrivateVault() !== privateVault) {
      founderRuntime.attachPrivateVault(privateVault);
    }
    return founderRuntime;
  }
  throw founderRuntimeError ?? new Error("Local state runtime is unavailable.");
}

function closeCollabHost(): void {
  const previous = collabSharing;
  collabSharing = undefined;
  collabHostError = undefined;
  void previous?.close().catch(() => undefined);
}

async function restartCollabHost(
  scope: Parameters<typeof PrivateVaultService.create>[1],
): Promise<void> {
  closeCollabHost();
  try {
    collabSharing = await startCollabSharing({
      onChanged: (change) => {
        if (
          primaryWindow &&
          !primaryWindow.isDestroyed() &&
          !primaryWindow.webContents.isDestroyed()
        ) {
          primaryWindow.webContents.send("teyrin:collab:changed", change);
        }
      },
      onOpen: () => {
        primaryWindow?.show();
        primaryWindow?.focus();
      },
      runtime: requireFounderRuntime,
      scope,
    });
  } catch (error) {
    collabHostError =
      error instanceof Error
        ? error
        : new Error("Project sharing host is unavailable.");
  }
}

function requireCollabHost(): CollabHostService {
  if (collabSharing) return collabSharing.host;
  throw collabHostError ?? new Error("Project sharing host is unavailable.");
}

function closePrivateVault(): void {
  const previous = privateVault;
  privateVault = undefined;
  founderRuntime?.attachPrivateVault(undefined);
  try {
    previous?.close();
  } catch {
    // Closing is best effort; the vault stays locked either way.
  }
}

async function restartPrivateVault(
  scope: Parameters<typeof PrivateVaultService.create>[1],
): Promise<void> {
  closePrivateVault();
  try {
    privateVault = await PrivateVaultService.create(
      app.getPath("userData"),
      scope,
      {
        onLockStateChanged: (status) => {
          if (
            primaryWindow &&
            !primaryWindow.isDestroyed() &&
            !primaryWindow.webContents.isDestroyed()
          ) {
            primaryWindow.webContents.send(
              "teyrin:private-vault:lock-changed",
              privateVaultStatusView(status),
            );
          }
        },
      },
    );
    founderRuntime?.attachPrivateVault(privateVault);
  } catch {
    // Private chats stay unavailable; the rest of the app keeps working.
    privateVault = undefined;
  }
}

function requirePrivateVault(): PrivateVaultService {
  if (privateVault) return privateVault;
  throw new Error("Private Vault is unavailable.");
}

async function createVoiceRuntime(): Promise<DesktopVoiceRuntime | undefined> {
  const credentialFor = (providerId: "gemini" | "openai") =>
    providerId === "gemini" ? "google" : "openai";
  try {
    return await DesktopVoiceRuntime.create({
      allowConfidentialCloud: (providerId) =>
        founderRuntime?.isConfidentialCloudAllowedFor(
          credentialFor(providerId),
        ) ?? false,
      getPlanAccess: async () => founderRuntime?.getPaidPlanAccess(),
      localeTag: () => app.getLocale(),
      readProviderCredential: async (providerId) =>
        (await founderRuntime?.readVoiceProviderCredential(
          credentialFor(providerId),
        )) ?? null,
      userDataDir: app.getPath("userData"),
    });
  } catch {
    return undefined;
  }
}

function requireVoiceRuntime(): DesktopVoiceRuntime {
  if (voiceRuntime) return voiceRuntime;
  throw new Error("Voice mode is unavailable.");
}

function requireDeveloperRuntime(): DeveloperDesktopRuntime {
  if (developerRuntime) return developerRuntime;
  throw (
    developerRuntimeError ??
    new Error("Development connections are unavailable.")
  );
}

function requireGoogleRuntime(): GoogleDesktopRuntime {
  if (googleRuntime) return googleRuntime;
  throw googleRuntimeError ?? new Error("Google connection is unavailable.");
}

function requireScheduledTaskRuntime(): DesktopScheduledTaskRuntime {
  if (scheduledTaskRuntime) return scheduledTaskRuntime;
  throw (
    scheduledTaskRuntimeError ?? new Error("Scheduled tasks are unavailable.")
  );
}

async function createScheduledTaskRuntime(
  sessionState: ReturnType<DesktopSessionAuthority["issue"]>,
): Promise<DesktopScheduledTaskRuntime> {
  const created = await createScheduledTaskRuntimeForMain(sessionState, {
    getCompanionServer: () => companionLifecycle.getCompanionServer(),
    getDeveloperRuntime: () => developerRuntime,
    getGoogleRuntime: () => googleRuntime,
    getMicrosoftRuntime: () => microsoftRuntime,
    openSchedule: (scheduleId) => {
      showOrCreatePrimaryWindow();
      const target = primaryWindow;
      if (!target || target.isDestroyed()) return;
      const send = () =>
        target.webContents.send("teyrin:schedule:open", { scheduleId });
      if (target.webContents.isLoading()) {
        target.webContents.once("did-finish-load", send);
      } else {
        send();
      }
    },
    requireFounderRuntime,
    requireMicrosoftRuntime,
    trackWorkspaceOperation,
  });
  // Chats can set up a scheduled task once the owner approves its card.
  founderRuntime?.attachScheduleCreator(async (request) => {
    const record = await created.create(request);
    return {
      name: record.name,
      ...(record.nextRunAt ? { nextRunAt: record.nextRunAt } : {}),
    };
  });
  return created;
}

function notifyDesktopConversationsChanged(event: {
  readonly conversationId: string;
  readonly runId: string;
  readonly status?: string;
  readonly type: "chat_finished" | "chat_started";
}): void {
  if (
    !primaryWindow ||
    primaryWindow.isDestroyed() ||
    primaryWindow.webContents.isDestroyed()
  ) {
    return;
  }
  primaryWindow.webContents.send("teyrin:chat:conversations-changed", event);
  primaryWindow.webContents.send("teyrin:companion:sync", event);
}

async function listMcpToolDetails(
  input: unknown,
): Promise<readonly McpServerToolDetailV1[]> {
  let rawId: unknown = input;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    rawId = record["serverId"] ?? record["id"];
  }
  const serverId = requireIdentifier(rawId, "serverId");
  const runtime = requireFounderRuntime();
  const runtimeWithDetails = runtime as FounderDesktopRuntime & {
    readonly listMcpServerToolDetails?: (
      id: string,
    ) =>
      | Promise<readonly McpServerToolDetailV1[]>
      | readonly McpServerToolDetailV1[];
  };
  if (typeof runtimeWithDetails.listMcpServerToolDetails === "function") {
    return await runtimeWithDetails.listMcpServerToolDetails(serverId);
  }
  const servers = await runtime.listMcpServers();
  const server = servers.find((entry) => entry.id === serverId);
  if (!server) return [];
  const alwaysAllowed = new Set(runtime.getAlwaysAllowedTools());
  const serverEnabled = server.enabled && server.status === "ready";
  return server.tools.map((toolName) => {
    const parts = toolName.split(".");
    const serverToolName =
      parts.length >= 3 ? parts.slice(2).join(".") : toolName;
    const isAlwaysAllowed =
      alwaysAllowed.has(toolName) && !HIGH_RISK_ALWAYS_ALLOW_SET.has(toolName);
    return {
      alwaysAsk: !isAlwaysAllowed,
      description: `Tool provided by ${server.name} (${serverToolName}).`,
      destructiveHint: false,
      effectClass: "write" as const,
      enabled: serverEnabled,
      name: toolName,
      openWorldHint: false,
      readOnlyClaim: false,
      serverToolName,
    };
  });
}

function isPathContainedInRoot(
  candidatePath: string,
  rootPath: string,
): boolean {
  const normRoot =
    process.platform === "win32" ? rootPath.toLowerCase() : rootPath;
  const normCandidate =
    process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate === normRoot || normCandidate.startsWith(rootWithSep);
}

async function resolveAllowedPreviewRoots(): Promise<readonly string[]> {
  const candidates = [join(app.getPath("userData"), "artifact-previews")];
  try {
    const activeWorkspaceRoot = founderRuntime?.getActiveCodeWorkspaceRoot();
    if (activeWorkspaceRoot) {
      candidates.push(activeWorkspaceRoot);
    }
  } catch {
    // Active code workspace is optional.
  }
  const roots: string[] = [];
  for (const candidate of candidates) {
    try {
      const candidateStat = await lstat(candidate);
      if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
        continue;
      }
      roots.push(await realpath(candidate));
    } catch {
      // Directory may not exist yet.
    }
  }
  return roots;
}

async function assertNoSymlinkPathUnderRoot(
  rootRealPath: string,
  targetPath: string,
): Promise<string> {
  const resolvedTarget = resolve(targetPath);
  if (!isPathContainedInRoot(resolvedTarget, rootRealPath)) {
    throw new TypeError(
      "Artifact preview path is outside allowed preview directories.",
    );
  }
  const rel = relative(rootRealPath, resolvedTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new TypeError(
      "Artifact preview path is outside allowed preview directories.",
    );
  }
  let current = rootRealPath;
  const segments = rel.split(sep).filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new TypeError(
        "Artifact preview path must not traverse parent directories.",
      );
    }
    current = join(current, segment);
    const segmentStat = await lstat(current);
    if (segmentStat.isSymbolicLink()) {
      throw new TypeError(
        "Symbolic links are not allowed in artifact preview paths.",
      );
    }
  }
  const canonicalTarget = await realpath(resolvedTarget);
  if (!isPathContainedInRoot(canonicalTarget, rootRealPath)) {
    throw new TypeError(
      "Artifact preview path is outside allowed preview directories.",
    );
  }
  return canonicalTarget;
}

function encodeValidatedPngBase64(bytesBase64: string): string | null {
  if (
    !bytesBase64 ||
    bytesBase64 === ARTIFACT_PDF_PLACEHOLDER_PNG_BASE64 ||
    bytesBase64.length >
      Math.ceil((MAX_ARTIFACT_PREVIEW_PAGE_BYTES * 4) / 3) + 4
  ) {
    return null;
  }
  const bytes = Buffer.from(bytesBase64, "base64");
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_ARTIFACT_PREVIEW_PAGE_BYTES ||
    bytes.byteLength < 8 ||
    !bytes.subarray(0, 8).equals(ARTIFACT_PREVIEW_PNG_MAGIC)
  ) {
    return null;
  }
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

async function readSafePngDataUrl(
  rootRealPath: string,
  filePath: string,
): Promise<string | null> {
  const safePath = await assertNoSymlinkPathUnderRoot(rootRealPath, filePath);
  const fileStat = await lstat(safePath);
  if (
    fileStat.isSymbolicLink() ||
    !fileStat.isFile() ||
    fileStat.size <= 0 ||
    fileStat.size > MAX_ARTIFACT_PREVIEW_PAGE_BYTES
  ) {
    return null;
  }
  const bytes = await readFile(safePath);
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_ARTIFACT_PREVIEW_PAGE_BYTES ||
    bytes.byteLength < 8 ||
    !bytes.subarray(0, 8).equals(ARTIFACT_PREVIEW_PNG_MAGIC)
  ) {
    return null;
  }
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

async function collectPngPagesFromDirectory(
  rootRealPath: string,
  directoryPath: string,
  fileFilter?: (name: string) => boolean,
): Promise<readonly ArtifactPreviewPageV1[]> {
  const safeDir = await assertNoSymlinkPathUnderRoot(
    rootRealPath,
    directoryPath,
  );
  const dirStat = await lstat(safeDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
  const entries = await readdir(safeDir, { withFileTypes: true });
  const pngNames = entries
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        entry.isFile() &&
        entry.name.toLowerCase().endsWith(".png") &&
        (!fileFilter || fileFilter(entry.name)),
    )
    .map((entry) => entry.name)
    .sort((left, right) =>
      left.localeCompare(right, undefined, {
        numeric: true,
        sensitivity: "base",
      }),
    )
    .slice(0, MAX_ARTIFACT_PREVIEW_PAGES);

  const pages: ArtifactPreviewPageV1[] = [];
  for (const name of pngNames) {
    const dataUrl = await readSafePngDataUrl(rootRealPath, join(safeDir, name));
    if (dataUrl) {
      pages.push({ dataUrl, page: pages.length + 1 });
    }
    if (pages.length >= MAX_ARTIFACT_PREVIEW_PAGES) break;
  }
  return pages;
}

async function readStoredArtifactPreviewsFromRepository(
  artifactId: string,
): Promise<readonly ArtifactPreviewPageV1[]> {
  if (!founderRuntime || !workspaceRuntime) return [];
  try {
    const { DocumentEngineRepository, GeneratedArtifactRepositoryV2 } =
      await import("@teyrin/document-engine");
    const localState = founderRuntime.getLocalState();
    const scope = workspaceRuntime.activeScope();
    const generated = new GeneratedArtifactRepositoryV2(
      localState,
    ).loadArtifact(scope, artifactId);
    const rawPreviews =
      generated?.artifact.status === "ready" &&
      generated.verification.status === "passed"
        ? generated.previews
        : (() => {
            const mapped = new DocumentEngineRepository(
              localState,
            ).loadArtifact(scope, artifactId);
            return mapped?.artifact.status === "ready" &&
              mapped.version.status === "ready" &&
              mapped.verification.status === "passed"
              ? mapped.previews
              : [];
          })();
    const pages: ArtifactPreviewPageV1[] = [];
    for (const preview of rawPreviews) {
      if (pages.length >= MAX_ARTIFACT_PREVIEW_PAGES) break;
      if (preview.mediaType !== "image/png") continue;
      if (preview.sizeBytes > MAX_ARTIFACT_PREVIEW_PAGE_BYTES) continue;
      const dataUrl = encodeValidatedPngBase64(preview.bytesBase64);
      if (dataUrl) {
        pages.push({ dataUrl, page: pages.length + 1 });
      }
    }
    return pages;
  } catch {
    return [];
  }
}

async function readStoredGeneratedImagePreview(
  previewRootRealPath: string,
  artifactId: string,
): Promise<readonly ArtifactPreviewPageV1[]> {
  const imageJsonPath = join(
    previewRootRealPath,
    "generated-images",
    `${artifactId}.json`,
  );
  try {
    const safePath = await assertNoSymlinkPathUnderRoot(
      previewRootRealPath,
      imageJsonPath,
    );
    const fileStat = await lstat(safePath);
    if (
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.size <= 0 ||
      fileStat.size > MAX_STORED_IMAGE_ARTIFACT_JSON_BYTES
    ) {
      return [];
    }
    const parsed = JSON.parse(await readFile(safePath, "utf8")) as {
      readonly bytesBase64?: unknown;
      readonly mediaType?: unknown;
    };
    if (
      parsed.mediaType === "image/png" &&
      typeof parsed.bytesBase64 === "string"
    ) {
      const dataUrl = encodeValidatedPngBase64(parsed.bytesBase64);
      if (dataUrl) return [{ dataUrl, page: 1 }];
    }
  } catch {
    return [];
  }
  return [];
}

function parseArtifactPreviewInput(input: unknown): string {
  let raw: unknown = input;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    raw = record["artifactId"] ?? record["path"];
  }
  if (typeof raw !== "string") {
    throw new TypeError("Artifact identifier or preview path is required.");
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 1_024 ||
    // eslint-disable-next-line no-control-regex -- reject NUL and ASCII control chars in preview paths
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new TypeError("Artifact identifier or preview path is invalid.");
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(trimmed)) {
    throw new TypeError(
      "Artifact preview path must not traverse parent directories.",
    );
  }
  return trimmed;
}

async function listArtifactPreviewPages(
  input: unknown,
): Promise<readonly ArtifactPreviewPageV1[]> {
  const trimmed = parseArtifactPreviewInput(input);
  const ext = extname(trimmed).toLowerCase();
  const isPlainArtifactId =
    SAFE_ARTIFACT_ID_PATTERN.test(trimmed) &&
    !trimmed.includes("/") &&
    !trimmed.includes("\\") &&
    ![".docx", ".pdf", ".png", ".pptx", ".xlsx"].includes(ext);

  if (isPlainArtifactId) {
    const repoPages = await readStoredArtifactPreviewsFromRepository(trimmed);
    if (repoPages.length > 0) return repoPages;
  }

  const allowedRoots = await resolveAllowedPreviewRoots();
  if (isPlainArtifactId && allowedRoots.length > 0) {
    const previewRoot = allowedRoots[0]!;
    const imagePages = await readStoredGeneratedImagePreview(
      previewRoot,
      trimmed,
    );
    if (imagePages.length > 0) return imagePages;
  }

  if (isAbsolute(trimmed)) {
    const resolvedInput = resolve(trimmed);
    const matchingRoot = allowedRoots.find((root) =>
      isPathContainedInRoot(resolvedInput, root),
    );
    if (!matchingRoot) {
      throw new TypeError(
        "Artifact preview path is outside allowed preview directories.",
      );
    }
    return listPreviewPagesAtPathUnderRoot(matchingRoot, resolvedInput);
  }

  for (const root of allowedRoots) {
    const candidate = resolve(root, trimmed);
    if (!isPathContainedInRoot(candidate, root)) {
      throw new TypeError(
        "Artifact preview path is outside allowed preview directories.",
      );
    }
    const pages = await listPreviewPagesAtPathUnderRoot(root, candidate);
    if (pages.length > 0) return pages;

    if (isPlainArtifactId) {
      const prefixPages = await collectPngPagesFromDirectory(
        root,
        root,
        (name) =>
          name.toLowerCase().startsWith(`${trimmed.toLowerCase()}-`) ||
          name.toLowerCase().startsWith(`${trimmed.toLowerCase()}_`) ||
          name.toLowerCase() === `${trimmed.toLowerCase()}.png`,
      );
      if (prefixPages.length > 0) return prefixPages;
    }
  }

  return [];
}

async function listPreviewPagesAtPathUnderRoot(
  rootRealPath: string,
  candidatePath: string,
): Promise<readonly ArtifactPreviewPageV1[]> {
  let safePath: string;
  try {
    safePath = await assertNoSymlinkPathUnderRoot(rootRealPath, candidatePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
  const targetStat = await lstat(safePath);
  if (targetStat.isSymbolicLink()) {
    throw new TypeError(
      "Symbolic links are not allowed in artifact preview paths.",
    );
  }
  if (targetStat.isDirectory()) {
    return collectPngPagesFromDirectory(rootRealPath, safePath);
  }
  if (!targetStat.isFile()) return [];

  const ext = extname(safePath).toLowerCase();
  if (ext === ".png") {
    const dataUrl = await readSafePngDataUrl(rootRealPath, safePath);
    return dataUrl ? [{ dataUrl, page: 1 }] : [];
  }

  if ([".docx", ".pdf", ".pptx", ".xlsx"].includes(ext)) {
    const stem = basename(safePath, ext);
    const parentDir = resolve(safePath, "..");
    if (!isPathContainedInRoot(parentDir, rootRealPath)) return [];
    const candidateDirs = [
      join(parentDir, `${stem}-previews`),
      join(parentDir, `${stem}_previews`),
      join(parentDir, "previews"),
      join(parentDir, "slides"),
      join(parentDir, "pages"),
    ];
    for (const dir of candidateDirs) {
      try {
        const dirPages = await collectPngPagesFromDirectory(rootRealPath, dir);
        if (dirPages.length > 0) return dirPages;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
    }
    const stemLower = stem.toLowerCase();
    return collectPngPagesFromDirectory(
      rootRealPath,
      parentDir,
      (name) =>
        name.toLowerCase().startsWith(`${stemLower}-`) ||
        name.toLowerCase().startsWith(`${stemLower}_`) ||
        /^(?:slide|page)[-_]?\d+\.png$/iu.test(name),
    );
  }

  return [];
}
