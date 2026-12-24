import { randomBytes } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Teyrin's `secure/` folder and the encrypted key files in it are readable by
 * the owner only (0700 / 0600), and key files are replaced atomically so a
 * crash mid-write never leaves a truncated key behind.
 */
export async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700, recursive: true });
  if (process.platform !== "win32") {
    // mkdir leaves an existing folder's mode alone; tighten older installs.
    await chmod(path, 0o700);
  }
}

export async function writePrivateFile(
  path: string,
  data: string | Uint8Array,
): Promise<void> {
  await ensurePrivateDirectory(dirname(path));
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
