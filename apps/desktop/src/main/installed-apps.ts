import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Names of the apps installed on this computer, so "find the invoice in
 * Bear" is understood without Teyrin having to know every app. Only names
 * are read, and they stay on this computer.
 */

const REFRESH_MS = 10 * 60_000;

/** Too ordinary as words, or worked on rather than worked in. */
const NOT_A_HINT = new Set(
  [
    "Books",
    "Chess",
    "Claude",
    "ChatGPT",
    "Clock",
    "Console",
    "Cursor",
    "Dictionary",
    "Docker",
    "Electron",
    "Games",
    "Home",
    "iTerm",
    "Journal",
    "Music",
    "News",
    "Passwords",
    "Phone",
    "Preview",
    "Script Editor",
    "Shortcuts",
    "Terminal",
    "Teyrin",
    "Tips",
    "Warp",
  ].map((name) => name.toLowerCase()),
);

let cached:
  { readonly at: number; readonly names: readonly string[] } | undefined;

function listed(folder: string, ending: string, recursive: boolean): string[] {
  try {
    return readdirSync(folder, { encoding: "utf8", recursive })
      .filter((name) => name.toLowerCase().endsWith(ending))
      .map((name) => name.split(/[\\/]/u).at(-1)!.slice(0, -ending.length));
  } catch {
    return [];
  }
}

/** The plain name in each of Linux's desktop entries that is meant to be seen. */
export function desktopEntryName(entry: string): string | undefined {
  const main = entry.split(/^\[(?!Desktop Entry\])/mu)[0] ?? "";
  if (/^(?:NoDisplay|Hidden)\s*=\s*true/mu.test(main)) return undefined;
  if (/^Categories\s*=.*\bTerminalEmulator\b/mu.test(main)) return undefined;
  return /^Name\s*=\s*(.{1,80}?)\s*$/mu.exec(main)?.[1];
}

function desktopEntryNames(folder: string): string[] {
  try {
    return readdirSync(folder)
      .filter((name) => name.endsWith(".desktop"))
      .slice(0, 2_000)
      .flatMap((name) => {
        try {
          return (
            desktopEntryName(
              readFileSync(join(folder, name), "utf8").slice(0, 65_536),
            ) ?? []
          );
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

export function appHints(names: readonly string[]): readonly string[] {
  return [...new Set(names)].filter(
    (name) => name.length > 2 && !NOT_A_HINT.has(name.toLowerCase()),
  );
}

export function installedAppNames(now = Date.now()): readonly string[] {
  if (cached && now - cached.at < REFRESH_MS) return cached.names;
  const names =
    process.platform === "darwin"
      ? [
          "/Applications",
          "/Applications/Utilities",
          "/System/Applications",
          join(homedir(), "Applications"),
        ].flatMap((folder) => listed(folder, ".app", false))
      : process.platform === "win32"
        ? [process.env["ProgramData"], process.env["APPDATA"]].flatMap(
            (root) =>
              root
                ? listed(
                    join(
                      root,
                      "Microsoft",
                      "Windows",
                      "Start Menu",
                      "Programs",
                    ),
                    ".lnk",
                    true,
                  )
                : [],
          )
        : [
            "/usr/share/applications",
            "/usr/local/share/applications",
            "/var/lib/snapd/desktop/applications",
            "/var/lib/flatpak/exports/share/applications",
            join(homedir(), ".local/share/applications"),
            join(homedir(), ".local/share/flatpak/exports/share/applications"),
          ].flatMap(desktopEntryNames);
  cached = { at: now, names: appHints(names) };
  return cached.names;
}
