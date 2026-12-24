import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
} from "node:fs/promises";
import { join } from "node:path";

export const CHROME_EXTENSION_FOLDER_NAME = "Teyrin Chrome Extension";

/** A folder this app made earlier: a real folder holding Teyrin's manifest. */
async function isOurs(folder: string): Promise<boolean> {
  const details = await lstat(folder).catch(() => null);
  if (!details?.isDirectory()) return false;
  try {
    const manifest = JSON.parse(
      await readFile(join(folder, "manifest.json"), "utf8"),
    ) as { readonly name?: unknown };
    return manifest.name === "Teyrin";
  } catch {
    return false;
  }
}

async function sync(source: string, target: string): Promise<void> {
  const wanted = (await readdir(source, { withFileTypes: true })).filter(
    (entry) => entry.isFile() && !entry.name.startsWith("."),
  );
  await mkdir(target, { recursive: true });
  for (const { name } of wanted) {
    const to = join(target, name);
    const before = await lstat(to).catch(() => null);
    if (before?.isFile()) {
      const [next, current] = await Promise.all([
        readFile(join(source, name)),
        readFile(to),
      ]);
      if (next.equals(current)) continue;
    } else if (before) await rm(to, { force: true, recursive: true });
    await copyFile(join(source, name), to);
  }
}

/**
 * Chrome can only load an extension from a folder the owner can pick, and it
 * cannot look inside an app. So Teyrin keeps a copy somewhere easy to find,
 * and returns where it is.
 */
export async function placeChromeExtension(input: {
  /** Folders to try in order, such as Applications and then the home folder. */
  readonly parents: readonly string[];
  readonly source: string;
}): Promise<string> {
  const targets = input.parents.map((parent) =>
    join(parent, CHROME_EXTENSION_FOLDER_NAME),
  );
  const ours: string[] = [];
  for (const target of targets) if (await isOurs(target)) ours.push(target);
  for (const target of [...ours, ...targets]) {
    const existing = await lstat(target).catch(() => null);
    // Never write into something else that happens to have the same name.
    if (existing && !ours.includes(target)) continue;
    try {
      await sync(input.source, target);
      return target;
    } catch {
      // Not allowed to write here; try the next place.
    }
  }
  return input.source;
}

/** After an update, bring a copy made earlier up to date. Makes no new one. */
export async function refreshChromeExtension(input: {
  readonly parents: readonly string[];
  readonly source: string;
}): Promise<void> {
  for (const parent of input.parents) {
    const target = join(parent, CHROME_EXTENSION_FOLDER_NAME);
    if (await isOurs(target)) {
      await sync(input.source, target).catch(() => undefined);
    }
  }
}

/** Where the extension comes from, and where a copy may go. */
export function chromeExtensionPlaces(input: {
  readonly development: string;
  readonly home: string;
  readonly packaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly resources: string;
}): { readonly parents: readonly string[]; readonly source: string } {
  return {
    parents:
      input.platform === "darwin"
        ? ["/Applications", input.home]
        : [input.home],
    source: input.packaged
      ? join(input.resources, "chrome-extension")
      : input.development,
  };
}
