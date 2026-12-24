import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { BACKGROUND_LAUNCH_FLAG } from "./tray-lifecycle.js";

/**
 * Without a keyring Electron cannot encrypt on Linux, or would do so with a
 * key built into every copy of Chromium. Teyrin says so and stops, rather than
 * opening half-working or storing keys and chats that anyone could read.
 */
export function lacksLinuxKeyring(input: {
  readonly backend: string;
  readonly encryptionAvailable: boolean;
}): boolean {
  return !input.encryptionAvailable || input.backend === "basic_text";
}

/**
 * Chromium only looks for a keyring on desktops it knows by name. Others
 * (Sway, Hyprland, i3) usually run the same Secret Service, so ask for it.
 */
export function linuxPasswordStore(
  desktop: string | undefined,
): "gnome-libsecret" | undefined {
  return /KDE/iu.test(desktop ?? "") ? undefined : "gnome-libsecret";
}

export const LINUX_KEYRING_MESSAGE = {
  title: "Teyrin needs a keyring",
  detail:
    "Teyrin encrypts your keys, chats and memory with your system keyring, and none is available. Install and unlock GNOME Keyring or KDE Wallet, sign in to your desktop again, then open Teyrin.",
} as const;

/** One argument of a desktop entry's Exec line, quoted as the format requires. */
function execArgument(value: string): string {
  const escaped = value
    .replace(/["`$\\]/gu, (character) => `\\${character}`)
    .replace(/\\/gu, "\\\\")
    .replace(/%/gu, "%%");
  return `"${escaped}"`;
}

export function linuxAutostartEntry(execPath: string): string {
  if (/[\n\r]/u.test(execPath)) {
    throw new Error("The path to Teyrin cannot contain a line break.");
  }
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Teyrin",
    `Exec=${execArgument(execPath)} ${BACKGROUND_LAUNCH_FLAG}`,
    "Terminal=false",
    "",
  ].join("\n");
}

/** Electron has no login items on Linux; desktops read this folder instead. */
export async function syncLinuxAutostart(input: {
  readonly configDir: string;
  readonly enabled: boolean;
  readonly execPath: string;
}): Promise<void> {
  const folder = join(input.configDir, "autostart");
  const file = join(folder, "com.teyrin.desktop.desktop");
  if (!input.enabled) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(folder, { recursive: true });
  await writeFile(file, linuxAutostartEntry(input.execPath), { mode: 0o600 });
}
