import { isLinuxPlatform, isMacPlatform } from "./platform-shortcuts";

/**
 * Platform-correct wording for user-facing copy. Teyrin's main build is macOS,
 * so text must not talk about "this PC" or "Windows Credential Storage" there.
 */
const MAC = isMacPlatform();
const LINUX = isLinuxPlatform();

function pick(mac: string, windows: string, linux: string): string {
  return MAC ? mac : LINUX ? linux : windows;
}

export const OS_NAME = pick("macOS", "Windows", "Linux");
export const THIS_COMPUTER = pick("this Mac", "this PC", "this computer");
export const YOUR_COMPUTER = pick("your Mac", "your PC", "your computer");
/** Where safeStorage keeps secrets, phrased to follow "in" / "into". */
export const SECURE_STORAGE = pick(
  "your Mac's Keychain-protected storage",
  "Windows Credential Storage",
  "storage protected by your system keyring",
);
export const SYSTEM_OPEN_LABEL = pick(
  "Open in Preview",
  "Open in Windows",
  "Open in default app",
);
export const ANDROID_INSTALL_COMMAND = pick(
  "./scripts/install-android.sh",
  ".\\scripts\\install-android.ps1",
  "./scripts/install-android.sh",
);
export const ANDROID_INSTALL_SHELL = pick("Terminal", "PowerShell", "Terminal");
