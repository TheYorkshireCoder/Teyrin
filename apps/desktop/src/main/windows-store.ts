import { mkdirSync, readFileSync } from "node:fs";
import { join, win32 } from "node:path";

/**
 * The copy of Teyrin that people get from the Microsoft Store.
 *
 * Windows quietly redirects anything a Store app creates in AppData to a folder
 * of its own, so another program given the usual path finds nothing there: a
 * document opened in Word, a file handed to WSL. Teyrin therefore names that
 * folder itself, and every path it gives out is the real one. It also keeps this
 * copy's chats apart from those of a copy installed from the website, because
 * two copies sharing half of one database would damage it.
 *
 * Windows removes the folder when the app is uninstalled.
 */
export const STORE_PACKAGE_FILE = join("dist", "main", "windows-store.json");

/** Shown in Task Manager and in Settings > Apps > Startup. */
export const STORE_STARTUP_SETTINGS_URL = "ms-settings:startupapps";
export const STORE_UPDATES_URL = "ms-windows-store://downloadsandupdates";

const FAMILY_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{2,49}_[a-hjkmnp-tv-z0-9]{13}$/u;

export function parseStorePackage(raw: string): string | undefined {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const name = value["familyName"];
    return value["schemaVersion"] === 1 &&
      typeof name === "string" &&
      FAMILY_NAME.test(name)
      ? name
      : undefined;
  } catch {
    return undefined;
  }
}

export interface StoreFoldersV1 {
  readonly temp: string;
  readonly userData: string;
}

export function storeFolders(
  familyName: string,
  localAppData: string | undefined,
): StoreFoldersV1 | undefined {
  if (!localAppData || !win32.isAbsolute(localAppData)) return undefined;
  const own = win32.join(localAppData, "Packages", familyName, "LocalCache");
  return {
    temp: win32.join(own, "Temp"),
    userData: win32.join(own, "Teyrin"),
  };
}

/** Whether Windows is running this copy as a Store app. */
export function isStoreCopy(
  processLike: { readonly windowsStore?: boolean } = process,
): boolean {
  return processLike.windowsStore === true;
}

/**
 * Moves Teyrin's own files, and the temporary files of everything it starts,
 * to the folder Windows gave this app. Call before anything reads either.
 */
export function applyStoreFolders(input: {
  readonly appPath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly makeFolder?: (path: string) => void;
  readonly read?: (path: string) => string;
  readonly setPath: (name: "temp" | "userData", path: string) => void;
}): StoreFoldersV1 {
  const env = input.env ?? process.env;
  const read = input.read ?? ((path) => readFileSync(path, "utf8"));
  const makeFolder =
    input.makeFolder ?? ((path) => void mkdirSync(path, { recursive: true }));
  const familyName = parseStorePackage(
    read(join(input.appPath, STORE_PACKAGE_FILE)),
  );
  const folders = familyName
    ? storeFolders(familyName, env["LOCALAPPDATA"])
    : undefined;
  // Carrying on would put chats where the next start may not find them.
  if (!folders) throw new Error("This Store copy of Teyrin is not complete.");
  for (const name of ["userData", "temp"] as const) {
    makeFolder(folders[name]);
    input.setPath(name, folders[name]);
  }
  env["TEMP"] = folders.temp;
  env["TMP"] = folders.temp;
  return folders;
}
