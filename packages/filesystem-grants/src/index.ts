import { randomUUID } from "node:crypto";
import { type Stats } from "node:fs";
import { open, lstat, realpath, stat } from "node:fs/promises";
import {
  isAbsolute,
  join,
  parse,
  posix as posixPath,
  relative,
  resolve,
  sep,
  win32 as win32Path,
} from "node:path";

const WINDOWS_RESERVED_NAMES = new Set([
  "AUX",
  "CLOCK$",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "CON",
  "CONIN$",
  "CONOUT$",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
  "NUL",
  "PRN",
]);
const DEFAULT_MAX_READ_BYTES = 8 * 1_024 * 1_024;
const READ_CHUNK_BYTES = 64 * 1_024;

export class FilesystemGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FilesystemGrantError";
  }
}

/**
 * Opaque local filesystem grant. The native root is intentionally private so
 * callers can neither cite nor audit a host path by accident.
 */
export class FilesystemGrant {
  readonly #canonicalRoot: string;

  readonly id: string;

  private constructor(canonicalRoot: string) {
    this.#canonicalRoot = canonicalRoot;
    this.id = `grant_${randomUUID()}`;
  }

  static async create(rootPath: string): Promise<FilesystemGrant> {
    if (!rootPath || rootPath.includes("\0") || !isAbsolute(rootPath)) {
      throw new FilesystemGrantError(
        "Filesystem grant root must be an absolute native path.",
      );
    }
    const requestedRoot = resolve(rootPath);
    await assertTraversalIsPlainDirectories(requestedRoot);
    const canonicalRoot = await realpath(requestedRoot);
    await assertPlainDirectory(canonicalRoot, "Filesystem grant root");
    return new FilesystemGrant(canonicalRoot);
  }

  /**
   * Reads one regular file after proving every traversal component remains in
   * this grant. The path itself never leaves this boundary.
   */
  async readText(
    relativePath: string,
    maxBytes = DEFAULT_MAX_READ_BYTES,
  ): Promise<string> {
    try {
      const bytes = await this.#readBytes(relativePath, maxBytes);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new FilesystemGrantError(
          "Filesystem grant target is not valid UTF-8 text.",
        );
      }
    } catch (error) {
      if (error instanceof FilesystemGrantError) throw error;
      throw new FilesystemGrantError("Filesystem grant read failed.");
    }
  }

  /**
   * Reads verified binary bytes through the same canonical grant policy used
   * by text imports. The native path remains private to this object.
   */
  async readBytes(
    relativePath: string,
    maxBytes = DEFAULT_MAX_READ_BYTES,
  ): Promise<Uint8Array> {
    try {
      return await this.#readBytes(relativePath, maxBytes);
    } catch (error) {
      if (error instanceof FilesystemGrantError) throw error;
      throw new FilesystemGrantError("Filesystem grant read failed.");
    }
  }

  async #readBytes(relativePath: string, maxBytes: number): Promise<Buffer> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new FilesystemGrantError("Filesystem grant read limit is invalid.");
    }
    const segments = parseRelativePath(relativePath);
    const candidate = join(this.#canonicalRoot, ...segments);
    await assertTraversalIsPlainDirectories(candidate, this.#canonicalRoot);
    await assertPlainFile(candidate, "Filesystem grant target");

    const canonicalTarget = await realpath(candidate);
    assertContained(this.#canonicalRoot, canonicalTarget);
    await assertPlainFile(canonicalTarget, "Filesystem grant target");

    const handle = await open(canonicalTarget, "r");
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size < 0) {
        throw new FilesystemGrantError(
          "Filesystem grant target must be a regular file.",
        );
      }
      if (opened.size > maxBytes) {
        throw new FilesystemGrantError(
          "Filesystem grant target exceeds the read limit.",
        );
      }

      const stableTarget = await realpath(candidate);
      assertContained(this.#canonicalRoot, stableTarget);
      await assertPlainFile(stableTarget, "Filesystem grant target");
      const stable = await stat(stableTarget);
      if (!sameFile(opened, stable)) {
        throw new FilesystemGrantError(
          "Filesystem grant target changed while it was being opened.",
        );
      }

      const chunks: Buffer[] = [];
      let bytesRead = 0;
      while (true) {
        const remaining = maxBytes + 1 - bytesRead;
        if (remaining <= 0) {
          throw new FilesystemGrantError(
            "Filesystem grant target exceeds the read limit.",
          );
        }
        const buffer = Buffer.allocUnsafe(
          Math.min(READ_CHUNK_BYTES, remaining),
        );
        const result = await handle.read(
          buffer,
          0,
          buffer.byteLength,
          bytesRead,
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
        if (bytesRead > maxBytes) {
          throw new FilesystemGrantError(
            "Filesystem grant target exceeds the read limit.",
          );
        }
        chunks.push(buffer.subarray(0, result.bytesRead));
      }
      const finalOpened = await handle.stat();
      const finalTarget = await realpath(candidate);
      assertContained(this.#canonicalRoot, finalTarget);
      await assertPlainFile(finalTarget, "Filesystem grant target");
      const finalStable = await stat(finalTarget);
      if (
        bytesRead !== opened.size ||
        !sameFile(opened, finalOpened) ||
        !sameFile(opened, finalStable)
      ) {
        throw new FilesystemGrantError(
          "Filesystem grant target changed while it was being read.",
        );
      }
      return Buffer.concat(chunks, bytesRead);
    } finally {
      await handle.close();
    }
  }
}

function parseRelativePath(relativePath: string): readonly string[] {
  for (const character of relativePath) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint === 0x7f) {
      throw new FilesystemGrantError("Filesystem grant path is not permitted.");
    }
  }
  if (
    !relativePath ||
    relativePath.length > 4_096 ||
    relativePath.includes("\0") ||
    isAbsolute(relativePath) ||
    isWindowsAbsoluteOrDevicePath(relativePath)
  ) {
    throw new FilesystemGrantError("Filesystem grant path is not relative.");
  }
  const segments = relativePath.split(/[\\/]/u);
  if (!segments.length || segments.some((segment) => !segment)) {
    throw new FilesystemGrantError("Filesystem grant path is malformed.");
  }
  for (const segment of segments) {
    if (
      segment === "." ||
      segment === ".." ||
      segment.includes(":") ||
      isWindowsReservedName(segment)
    ) {
      throw new FilesystemGrantError("Filesystem grant path is not permitted.");
    }
  }
  return segments;
}

function isWindowsAbsoluteOrDevicePath(value: string): boolean {
  return (
    /^[a-zA-Z]:[\\/]/u.test(value) ||
    /^(?:\\\\|\/\/)(?:\.|\?)(?:\\|\/)/u.test(value) ||
    /^(?:\\\\|\/\/)/u.test(value)
  );
}

function isWindowsReservedName(segment: string): boolean {
  const baseName = segment.split(".", 1)[0]?.trimEnd().toUpperCase();
  return baseName !== undefined && WINDOWS_RESERVED_NAMES.has(baseName);
}

const MACOS_SYSTEM_ROOT_SYMLINKS = new Set<string>(["/etc", "/tmp", "/var"]);

async function assertTraversalIsPlainDirectories(
  target: string,
  canonicalRoot?: string,
): Promise<void> {
  const resolvedTarget = resolve(target);
  const parsed = parse(resolvedTarget);
  let current = parsed.root;
  const components = resolvedTarget
    .slice(parsed.root.length)
    .split(sep)
    .filter(Boolean);
  const finalIndex = components.length - 1;

  for (const [index, component] of components.entries()) {
    current = join(current, component);
    if (canonicalRoot && index === finalIndex) break;
    if (
      process.platform === "darwin" &&
      !canonicalRoot &&
      MACOS_SYSTEM_ROOT_SYMLINKS.has(current)
    ) {
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink() || metadata.isDirectory()) {
        continue;
      }
    }
    await assertPlainDirectory(current, "Filesystem grant traversal");
  }
}

async function assertPlainDirectory(
  path: string,
  label: string,
): Promise<void> {
  const metadata = await lstat(path);
  if (isReparsePoint(metadata) || !metadata.isDirectory()) {
    throw new FilesystemGrantError(`${label} must not be a reparse directory.`);
  }
}

async function assertPlainFile(path: string, label: string): Promise<void> {
  const metadata = await lstat(path);
  if (isReparsePoint(metadata) || !metadata.isFile()) {
    throw new FilesystemGrantError(`${label} must be a regular file.`);
  }
}

function isReparsePoint(metadata: Stats): boolean {
  const nativeMetadata = metadata as Stats & {
    isReparsePoint?: () => boolean;
    reparsePoint?: boolean;
  };
  return (
    metadata.isSymbolicLink() ||
    nativeMetadata.isReparsePoint?.() === true ||
    nativeMetadata.reparsePoint === true
  );
}

/**
 * Checks whether `target` is contained within `root`, applying Windows and
 * macOS APFS case-insensitive (and NFC) normalization when comparing paths.
 */
export function isPathContained(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!root || !target || root.includes("\0") || target.includes("\0")) {
    return false;
  }
  const comparableRoot = normaliseNativePath(root, platform);
  const comparableTarget = normaliseNativePath(target, platform);
  const separator = platform === "win32" ? "\\" : "/";
  const pathLib = platform === "win32" ? win32Path : posixPath;
  const difference =
    platform === process.platform
      ? relative(comparableRoot, comparableTarget)
      : pathLib.relative(comparableRoot, comparableTarget);
  return !(
    difference === ".." ||
    difference.startsWith(`..${separator}`) ||
    (platform === process.platform
      ? isAbsolute(difference)
      : pathLib.isAbsolute(difference))
  );
}

function assertContained(root: string, target: string): void {
  if (!isPathContained(root, target)) {
    throw new FilesystemGrantError(
      "Filesystem grant target is outside the selected root.",
    );
  }
}

export function normaliseNativePath(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return path.toLocaleLowerCase("en-US");
  if (platform === "darwin") {
    return path.normalize("NFC").toLocaleLowerCase("en-US");
  }
  return path;
}

function sameFile(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs
  );
}
