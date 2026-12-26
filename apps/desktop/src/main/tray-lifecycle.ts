export const BACKGROUND_LAUNCH_FLAG = "--background";

export function isBackgroundLaunch(argv: readonly string[]): boolean {
  return argv.includes(BACKGROUND_LAUNCH_FLAG);
}

export function shouldHideToTrayOnClose(input: {
  readonly companionEnabled: boolean;
  readonly isQuitting: boolean;
  readonly proactiveHeartbeatEnabled?: boolean;
  readonly runInTray: boolean;
}): boolean {
  return (
    !input.isQuitting &&
    input.runInTray &&
    (input.companionEnabled || Boolean(input.proactiveHeartbeatEnabled))
  );
}

export function shouldShutdownOnWindowAllClosed(input: {
  readonly companionEnabled: boolean;
  readonly isQuitting: boolean;
  readonly platform?: NodeJS.Platform;
  readonly proactiveHeartbeatEnabled?: boolean;
  readonly resourcesCleanedUp: boolean;
  readonly runInTray: boolean;
}): { readonly shouldQuit: boolean; readonly shouldShutdown: boolean } {
  const platform = input.platform ?? process.platform;
  if (platform === "darwin") {
    return {
      shouldQuit: false,
      shouldShutdown: input.isQuitting && !input.resourcesCleanedUp,
    };
  }
  if (
    !input.isQuitting &&
    !input.resourcesCleanedUp &&
    shouldHideToTrayOnClose({
      companionEnabled: input.companionEnabled,
      isQuitting: input.isQuitting,
      ...(input.proactiveHeartbeatEnabled !== undefined
        ? { proactiveHeartbeatEnabled: input.proactiveHeartbeatEnabled }
        : {}),
      runInTray: input.runInTray,
    })
  ) {
    return { shouldQuit: false, shouldShutdown: false };
  }
  return { shouldQuit: true, shouldShutdown: true };
}

export interface TrayIconAssetCandidateV1 {
  readonly fileName: string;
  readonly isTemplate?: boolean;
  readonly resize16?: boolean;
}

export function resolveTrayIconAssetCandidates(
  platform: NodeJS.Platform = process.platform,
): readonly TrayIconAssetCandidateV1[] {
  if (platform === "darwin") {
    return [
      { fileName: "teyrin-trayTemplate.png", isTemplate: true },
      { fileName: "teyrin-logo-v1.png", resize16: true },
    ];
  }
  // Linux cannot read .ico files.
  if (platform === "linux") {
    return [{ fileName: "teyrin-logo-v1.png", resize16: true }];
  }
  return [
    { fileName: "teyrin.ico" },
    { fileName: "teyrin-logo-v1.png", resize16: true },
  ];
}

export function resolveLoginItemSettings(input: {
  /** Windows alone starts a Store app, from a switch in its own Settings. */
  readonly isStoreCopy?: boolean;
  readonly isTestCopy?: boolean;
  readonly execPath: string;
  readonly isPackaged: boolean;
  readonly platform?: NodeJS.Platform;
  readonly startWithWindows: boolean;
}): {
  readonly args?: string[];
  readonly openAsHidden?: boolean;
  readonly openAtLogin: boolean;
  readonly path?: string;
} | null {
  // Login items are shared across profiles. A test copy must never change them.
  if (!input.isPackaged || input.isTestCopy || input.isStoreCopy) {
    return null;
  }
  const platform = input.platform ?? process.platform;
  if (platform === "darwin") {
    return {
      openAsHidden: input.startWithWindows,
      openAtLogin: input.startWithWindows,
    };
  }
  return {
    args: [BACKGROUND_LAUNCH_FLAG],
    openAtLogin: input.startWithWindows,
    path: input.execPath,
  };
}

export function formatTrayStatusSummary(input: {
  readonly companionEnabled: boolean;
  readonly connectedClients: number;
  readonly proactiveHeartbeatEnabled?: boolean;
  readonly proactiveHeartbeatPaused?: boolean;
  readonly proactiveUnreadCount?: number;
  readonly running: boolean;
}): { readonly statusLabel: string; readonly tooltip: string } {
  const companionActive = input.companionEnabled && input.running;
  const companionLabel = companionActive
    ? input.connectedClients > 0
      ? `Mobile Companion: Connected (${input.connectedClients})`
      : "Mobile Companion: Ready"
    : "Mobile Companion: Off";
  const companionTip = companionActive
    ? input.connectedClients > 0
      ? `Mobile Companion active (${input.connectedClients} connected)`
      : "Mobile Companion ready"
    : null;

  if (!input.proactiveHeartbeatEnabled) {
    return {
      statusLabel: companionLabel,
      tooltip: companionTip ? `Teyrin — ${companionTip}` : "Teyrin",
    };
  }

  const unread = Math.max(0, Math.floor(input.proactiveUnreadCount ?? 0));
  const unreadSuffix = unread > 0 ? ` (${unread} unread)` : "";
  const proactiveLabel = input.proactiveHeartbeatPaused
    ? `Proactive: Paused${unreadSuffix}`
    : `Proactive: Active${unreadSuffix}`;
  const proactiveTip = input.proactiveHeartbeatPaused
    ? `Proactive paused${unreadSuffix}`
    : `Proactive watching${unreadSuffix}`;

  if (companionActive && companionTip) {
    return {
      statusLabel: `${companionLabel} · ${proactiveLabel}`,
      tooltip: `Teyrin — ${companionTip} · ${proactiveTip}`,
    };
  }

  return {
    statusLabel: proactiveLabel,
    tooltip: `Teyrin — ${proactiveTip}`,
  };
}
