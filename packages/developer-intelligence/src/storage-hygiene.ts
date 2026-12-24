/** Maximum individual file size (1 MiB) eligible for full content indexing. */
export const DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILE_BYTES = 1_048_576 as const;

/** Maximum file entries indexed in a single repository snapshot. */
export const DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILES = 10_000 as const;

export type IndexedFileSkipReasonV1 =
  | "binary_file"
  | "build_artifact"
  | "dependency_dir"
  | "oversized_file"
  | "vcs_dir";

const VCS_SEGMENT_RE = /(^|\/)\.git(\/|$)/u;

const DEPENDENCY_DIR_RE =
  /(^|\/)(node_modules|vendor|third_party|\.pnpm-store|\.venv|venv|__pycache__|\.gradle)(\/|$)/u;

const BUILD_ARTIFACT_DIR_RE =
  /(^|\/)(dist|build|out|target|coverage|generated|\.next|\.nuxt|\.svelte-kit|\.turbo|\.cache|\.parcel-cache|storybook-static)(\/|$)/u;

const BINARY_OR_GENERATED_EXTENSION_RE =
  /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|exe|dll|so|dylib|bin|wasm|sqlite|sqlite-wal|sqlite-shm|db|bak|pyc|class|jar|apk|aab|ipa|mp4|mov|avi|mkv|mp3|wav|flac|ogg|min\.js|min\.css|map)$/u;

const BINARY_MIME_PREFIXES = [
  "application/octet-stream",
  "application/pdf",
  "application/wasm",
  "application/zip",
  "audio/",
  "font/",
  "image/",
  "video/",
] as const;

export interface IndexedFileFilterOptionsV1 {
  readonly maxFileBytes?: number;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
}

/**
 * Classifies whether a repository file should be skipped during indexing to
 * avoid storing build artifacts, dependency directories, `.git` internals,
 * binary blobs, or oversized files in `developer-intelligence.sqlite`.
 */
export function shouldSkipIndexedFilePathV1(
  relativePath: string,
  options: IndexedFileFilterOptionsV1 = {},
): {
  readonly reason?: IndexedFileSkipReasonV1;
  readonly skip: boolean;
} {
  const normalized = relativePath
    .replaceAll("\\", "/")
    .replace(/^\.\/+/u, "")
    .toLowerCase();

  if (VCS_SEGMENT_RE.test(normalized)) {
    return { reason: "vcs_dir", skip: true };
  }
  if (DEPENDENCY_DIR_RE.test(normalized)) {
    return { reason: "dependency_dir", skip: true };
  }
  if (BUILD_ARTIFACT_DIR_RE.test(normalized)) {
    return { reason: "build_artifact", skip: true };
  }
  if (BINARY_OR_GENERATED_EXTENSION_RE.test(normalized)) {
    return { reason: "binary_file", skip: true };
  }
  if (options.mimeType) {
    const mime = options.mimeType.trim().toLowerCase();
    if (BINARY_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) {
      return { reason: "binary_file", skip: true };
    }
  }
  const maxFileBytes =
    options.maxFileBytes ?? DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILE_BYTES;
  if (
    options.sizeBytes !== undefined &&
    Number.isFinite(options.sizeBytes) &&
    options.sizeBytes > maxFileBytes
  ) {
    return { reason: "oversized_file", skip: true };
  }
  return { skip: false };
}

/**
 * Filters a list of repository files, skipping VCS internals, dependency
 * folders, build outputs, binaries, oversized files, and anything beyond the
 * bounded file count cap.
 */
export function filterIndexableRepositoryFilesV1<
  T extends {
    readonly mimeType?: string;
    readonly path: string;
    readonly sizeBytes?: number;
  },
>(
  files: readonly T[],
  options: {
    readonly maxFileBytes?: number;
    readonly maxFiles?: number;
  } = {},
): {
  readonly kept: readonly T[];
  readonly skipped: readonly {
    readonly path: string;
    readonly reason: IndexedFileSkipReasonV1 | "file_count_cap";
  }[];
} {
  const maxFiles = options.maxFiles ?? DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILES;
  const kept: T[] = [];
  const skipped: Array<{
    readonly path: string;
    readonly reason: IndexedFileSkipReasonV1 | "file_count_cap";
  }> = [];

  for (const file of files) {
    const check = shouldSkipIndexedFilePathV1(file.path, {
      ...(options.maxFileBytes !== undefined
        ? { maxFileBytes: options.maxFileBytes }
        : {}),
      ...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {}),
      ...(file.sizeBytes !== undefined ? { sizeBytes: file.sizeBytes } : {}),
    });
    if (check.skip && check.reason) {
      skipped.push({ path: file.path, reason: check.reason });
      continue;
    }
    if (kept.length >= maxFiles) {
      skipped.push({ path: file.path, reason: "file_count_cap" });
      continue;
    }
    kept.push(file);
  }
  return { kept, skipped };
}
