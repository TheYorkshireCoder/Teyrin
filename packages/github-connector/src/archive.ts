import { gunzipSync } from "node:zlib";

/** One file recovered from the archive. */
export interface ArchiveEntryV1 {
  readonly bytes: Buffer;
  readonly path: string;
}

export interface ArchiveExtractionV1 {
  readonly entries: readonly ArchiveEntryV1[];
  /** Entries left out, and why, so the snapshot can say what it omitted. */
  readonly omissions: readonly {
    readonly path: string;
    readonly reason: string;
  }[];
  readonly truncated: boolean;
}

const TAR_BLOCK_SIZE = 512;
const TAR_NAME_LEN = 100;
const TAR_PREFIX_OFFSET = 345;
const TAR_PREFIX_LEN = 155;
const TAR_SIZE_OFFSET = 124;
const TAR_SIZE_LEN = 12;
const TAR_TYPEFLAG_OFFSET = 156;
const TAR_MAGIC_OFFSET = 257;

/** Only these typeflags are ever extracted. Everything else is skipped. */
const REGULAR_FILE_TYPEFLAGS = new Set(["0", " "]);
const DIRECTORY_TYPEFLAG = "5";

/**
 * Reads a gzip'd tar archive without ever writing a byte to disk.
 *
 * GitHub's repository archive is the one place in this connector where the
 * provider hands over an opaque, compressed, attacker-influenced blob rather
 * than a JSON field Teyrin can bound and type. It is parsed here as adversarial
 * input: every size comes from bounded checks before it is trusted, and
 * nothing but a plain regular file ever produces bytes. There is no general
 * npm tar library here on purpose — those are built to write real files to a
 * real filesystem, and auditing "does this reader ever touch a path" is a
 * different, narrower question than auditing "does this writer ever escape a
 * destination directory".
 */
export function extractTarGz(
  compressed: Buffer,
  limits: {
    readonly maxEntries: number;
    readonly maxEntryBytes: number;
    readonly maxTotalBytes: number;
    readonly maxUncompressedBytes: number;
  },
): ArchiveExtractionV1 {
  const raw = safeGunzip(compressed, limits.maxUncompressedBytes);
  const entries: ArchiveEntryV1[] = [];
  const omissions: { path: string; reason: string }[] = [];
  let totalBytes = 0;
  let truncated = false;
  let offset = 0;
  let seenEntries = 0;
  const canonicalPaths = new Set<string>();

  while (offset + TAR_BLOCK_SIZE <= raw.length) {
    const header = raw.subarray(offset, offset + TAR_BLOCK_SIZE);
    // Two consecutive zero blocks mark the end of the archive.
    if (header.every((byte) => byte === 0)) break;

    seenEntries += 1;
    if (seenEntries > limits.maxEntries) {
      truncated = true;
      break;
    }

    const size = parseOctalSize(
      header.subarray(TAR_SIZE_OFFSET, TAR_SIZE_OFFSET + TAR_SIZE_LEN),
    );
    if (size === undefined) {
      omissions.push({ path: "(unreadable entry)", reason: "invalid_header" });
      break;
    }
    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    const bodyStart = offset + TAR_BLOCK_SIZE;
    if (bodyStart + paddedSize > raw.length) {
      omissions.push({ path: "(unreadable entry)", reason: "truncated_body" });
      break;
    }

    const typeflag = String.fromCharCode(header[TAR_TYPEFLAG_OFFSET] ?? 0);
    const name = readEntryName(header);
    // GitHub wraps everything in one "{owner}-{repo}-{sha}/" directory; that
    // prefix is stripped so the manifest reflects the repository, not the
    // archive's own naming.
    const path = stripArchiveRootPrefix(name);

    if (typeflag === DIRECTORY_TYPEFLAG || !path) {
      offset = bodyStart + paddedSize;
      continue;
    }
    if (!REGULAR_FILE_TYPEFLAGS.has(typeflag)) {
      // Symlinks, hardlinks, device files, fifos: never extracted, never
      // followed. A symlink inside an archive is a request to read something
      // outside the archive, and that request is refused outright.
      omissions.push({ path, reason: "not_a_regular_file" });
      offset = bodyStart + paddedSize;
      continue;
    }
    if (!isSafeRelativePath(path)) {
      omissions.push({ path, reason: "unsafe_path" });
      offset = bodyStart + paddedSize;
      continue;
    }
    // The next stage addresses files by path in a Map. Accepting duplicate or
    // case-colliding names would silently choose one attacker-controlled body
    // for a tree entry. Fail the snapshot instead of resolving ambiguity.
    const canonicalPath = path.replace(/\\/gu, "/").toLocaleLowerCase("en-US");
    if (canonicalPaths.has(canonicalPath)) {
      throw new Error(
        "GitHub archive contains duplicate or case-colliding paths.",
      );
    }
    canonicalPaths.add(canonicalPath);
    if (size > limits.maxEntryBytes) {
      omissions.push({ path, reason: "entry_too_large" });
      offset = bodyStart + paddedSize;
      continue;
    }
    if (totalBytes + size > limits.maxTotalBytes) {
      truncated = true;
      omissions.push({ path, reason: "budget" });
      offset = bodyStart + paddedSize;
      continue;
    }

    entries.push({
      bytes: Buffer.from(raw.subarray(bodyStart, bodyStart + size)),
      path,
    });
    totalBytes += size;
    offset = bodyStart + paddedSize;
  }

  return { entries, omissions: omissions.slice(0, 500), truncated };
}

/**
 * Decompresses with a hard ceiling, so a small download cannot expand into an
 * unbounded amount of memory. zlib is asked to enforce the limit itself rather
 * than checking the output after the fact, which would already be too late.
 */
function safeGunzip(compressed: Buffer, maxBytes: number): Buffer {
  // An empty download is never a legitimate gzip stream, and zlib's own error
  // for it is as generic as the size-bound error below - distinguished here
  // so a transport that silently returned nothing (a followed-but-unread
  // redirect, a dropped response body) reads as exactly that, not as an
  // oversized archive.
  if (compressed.byteLength === 0) {
    throw new Error("GitHub archive download was empty.");
  }
  try {
    return gunzipSync(compressed, { maxOutputLength: maxBytes });
  } catch {
    throw new Error(
      "GitHub archive could not be decompressed within its bound.",
    );
  }
}

function parseOctalSize(field: Buffer): number | undefined {
  // GNU tar can encode a size too large for octal as base-256, marked by a
  // high bit on the first byte. Teyrin's own byte ceilings make a legitimate
  // file that large impossible, so it is refused rather than decoded.
  if ((field[0] ?? 0) & 0x80) return undefined;
  const text = field.toString("ascii").replace(/\0.*$/su, "").trim();
  if (!/^[0-7]*$/u.test(text)) return undefined;
  const value = text ? Number.parseInt(text, 8) : 0;
  return Number.isSafeInteger(value) ? value : undefined;
}

function readEntryName(header: Buffer): string {
  const name = readNullPaddedString(header, 0, TAR_NAME_LEN);
  const prefix = readNullPaddedString(
    header,
    TAR_PREFIX_OFFSET,
    TAR_PREFIX_LEN,
  );
  return prefix ? `${prefix}/${name}` : name;
}

function readNullPaddedString(
  buffer: Buffer,
  start: number,
  length: number,
): string {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return (end === -1 ? slice : slice.subarray(0, end)).toString("utf8");
}

function stripArchiveRootPrefix(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? "" : path.slice(slash + 1);
}

/**
 * A path safe to treat as relative to the repository root.
 *
 * Refuses an absolute path, a `..` segment anywhere, a drive letter, a UNC
 * prefix and a null byte. This is the traversal boundary: nothing downstream
 * re-checks it, so it must be exact rather than a best effort.
 */
function isSafeRelativePath(path: string): boolean {
  if (!path || path.includes("\0")) return false;
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (/^[A-Za-z]:/u.test(path)) return false;
  const segments = path.split(/[/\\]/u);
  return segments.every(
    (segment) => segment !== ".." && segment !== "." && segment.length > 0,
  );
}

void TAR_MAGIC_OFFSET;
