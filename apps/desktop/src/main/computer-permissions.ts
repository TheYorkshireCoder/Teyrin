/**
 * macOS permissions computer control needs, read before acting (M10).
 *
 * Teyrin asks macOS itself (Electron's systemPreferences) whether it may send
 * input and read the UI tree (Accessibility) and see the screen (Screen
 * Recording). A missing permission is reported before any approval card, so
 * the owner is not asked to approve something that cannot work, and the
 * Settings screen shows the same status with a button to the right pane.
 * Nothing here grants a permission: only the owner can, in System Settings.
 * When the owner asks to set one up, Teyrin asks macOS once
 * (askMacToListTeyrin), which adds this exact signed copy to the list with
 * macOS's own prompt, so the switch the owner turns on applies to it.
 */
import { desktopCapturer, systemPreferences } from "electron";

import {
  MAC_ACCESSIBILITY_HELP,
  MAC_SCREEN_RECORDING_HELP,
} from "./computer-control-macos.js";

export type ComputerPermissionStateV1 =
  "granted" | "denied" | "not_determined" | "unknown" | "not_applicable";

export interface ComputerPermissionsV1 {
  readonly accessibility: ComputerPermissionStateV1;
  readonly screenRecording: ComputerPermissionStateV1;
}

export interface ComputerPermissionProbeV1 {
  readonly platform?: NodeJS.Platform;
  readonly isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
  readonly getMediaAccessStatus?: (mediaType: "screen") => string;
}

function electronProbe(): ComputerPermissionProbeV1 & {
  readonly requestScreenAccess?: () => Promise<unknown>;
} {
  // Outside Electron (unit tests) the module has no systemPreferences.
  const preferences = systemPreferences as
    | {
        readonly isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
        readonly getMediaAccessStatus?: (mediaType: "screen") => string;
      }
    | undefined;
  const capturer = desktopCapturer as
    | { readonly getSources?: (options: unknown) => Promise<unknown> }
    | undefined;
  return {
    ...(typeof capturer?.getSources === "function"
      ? {
          // Asking for a 1×1 screen thumbnail is what makes macOS list Teyrin
          // under Screen Recording; the image is discarded.
          requestScreenAccess: () =>
            capturer.getSources!({
              thumbnailSize: { height: 1, width: 1 },
              types: ["screen"],
            }),
        }
      : {}),
    ...(typeof preferences?.isTrustedAccessibilityClient === "function"
      ? {
          isTrustedAccessibilityClient: (prompt: boolean) =>
            preferences.isTrustedAccessibilityClient!(prompt),
        }
      : {}),
    ...(typeof preferences?.getMediaAccessStatus === "function"
      ? {
          getMediaAccessStatus: (mediaType: "screen") =>
            preferences.getMediaAccessStatus!(mediaType),
        }
      : {}),
  };
}

/**
 * Run only when the owner clicks "Open System Settings": macOS adds this copy
 * of Teyrin to the permission's list (switched off) and shows its own prompt.
 * Without it, a row left from an earlier, differently signed build can look
 * switched on while never applying to the copy that is running.
 */
export async function askMacToListTeyrin(
  permission: "accessibility" | "screenRecording",
  probe: ComputerPermissionProbeV1 & {
    readonly requestScreenAccess?: () => Promise<unknown>;
  } = electronProbe(),
): Promise<void> {
  if ((probe.platform ?? process.platform) !== "darwin") return;
  const current = readComputerPermissions(probe);
  try {
    if (permission === "accessibility") {
      if (current.accessibility !== "granted") {
        probe.isTrustedAccessibilityClient?.(true);
      }
      return;
    }
    if (current.screenRecording !== "granted") {
      await probe.requestScreenAccess?.();
    }
  } catch {
    // Opening System Settings still lets the owner add Teyrin by hand.
  }
}

/** What macOS currently allows Teyrin to do. Never prompts. */
export function readComputerPermissions(
  probe: ComputerPermissionProbeV1 = electronProbe(),
): ComputerPermissionsV1 {
  const platform = probe.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      accessibility: "not_applicable",
      screenRecording: "not_applicable",
    };
  }
  let accessibility: ComputerPermissionStateV1 = "unknown";
  try {
    if (probe.isTrustedAccessibilityClient) {
      accessibility = probe.isTrustedAccessibilityClient(false)
        ? "granted"
        : "denied";
    }
  } catch {
    accessibility = "unknown";
  }
  let screenRecording: ComputerPermissionStateV1;
  try {
    const status = probe.getMediaAccessStatus?.("screen");
    screenRecording =
      status === "granted"
        ? "granted"
        : status === "denied" || status === "restricted"
          ? "denied"
          : status === "not-determined"
            ? "not_determined"
            : "unknown";
  } catch {
    screenRecording = "unknown";
  }
  return { accessibility, screenRecording };
}

/**
 * The plain instruction to show instead of an approval card, or undefined if
 * the action can go ahead. Only a definite "denied" blocks: an unknown state
 * is left to the driver, which reports the same help if macOS refuses.
 */
export function computerPermissionProblem(
  needs: "input" | "screen",
  permissions: ComputerPermissionsV1 = readComputerPermissions(),
): string | undefined {
  if (needs === "input" && permissions.accessibility === "denied") {
    return MAC_ACCESSIBILITY_HELP;
  }
  if (needs === "screen" && permissions.screenRecording === "denied") {
    return MAC_SCREEN_RECORDING_HELP;
  }
  return undefined;
}

/** The System Settings pane for each permission (fixed addresses only). */
export const MAC_PERMISSION_SETTINGS_URLS = {
  accessibility:
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording:
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
} as const;
