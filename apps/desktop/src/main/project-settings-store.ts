import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface ProjectLinkedPathV1 {
  readonly addedAt: string;
  readonly id: string;
  readonly label: string;
  readonly path: string;
}

export interface ProjectSettingsV1 {
  readonly instructions: string;
  readonly linkedFiles: readonly ProjectLinkedPathV1[];
  readonly linkedFolders: readonly ProjectLinkedPathV1[];
  readonly linkedMailAccountId?: string;
  readonly preferredModelId?: string;
  readonly preferredRouteId?: string;
  readonly projectId: string;
  readonly updatedAt: string;
}

export interface ProjectSettingsPatchV1 {
  readonly instructions?: string;
  readonly linkedMailAccountId?: string | null;
  readonly preferredModelId?: string | null;
  readonly preferredRouteId?: string | null;
}

export interface ProjectLinkedPathInputV1 {
  readonly label?: string;
  readonly path: string;
}

export interface ProjectSettingsStoreOptionsV1 {
  readonly filePath: string;
  readonly now?: () => Date;
}

export class ProjectSettingsStoreError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid_path"
      | "invalid_project_id"
      | "not_found"
      | "storage_corrupted"
      | "system_root_rejected",
  ) {
    super(message);
    this.name = "ProjectSettingsStoreError";
  }
}

interface StoredFileV1 {
  readonly projects: Record<string, ProjectSettingsV1>;
  readonly version: 1;
}

const MAX_INSTRUCTIONS_CHARS = 32_000;
const MAX_LABEL_CHARS = 120;
const MAX_LINKED_ITEMS = 64;

const FORBIDDEN_UNIX_ROOTS = new Set([
  "/",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib64",
  "/library",
  // macOS keeps /etc, /var and /tmp under /private.
  "/private",
  "/proc",
  "/root",
  "/sbin",
  "/sys",
  "/system",
  "/usr",
  "/var",
]);

const FORBIDDEN_WINDOWS_SEGMENTS = new Set([
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "system volume information",
  "$recycle.bin",
  "recovery",
  "perflogs",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeProjectId(projectId: string): string {
  const trimmed = typeof projectId === "string" ? projectId.trim() : "";
  if (!trimmed || trimmed.length > 160 || /[\0\r\n]/u.test(trimmed)) {
    throw new ProjectSettingsStoreError(
      "A valid project ID is required.",
      "invalid_project_id",
    );
  }
  return trimmed;
}

function isSystemRootPath(canonicalPath: string): boolean {
  const normalized = canonicalPath.replace(/\\/gu, "/");
  const trimmed =
    normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
  const lower = trimmed.toLowerCase();

  // Bare Windows drive root (e.g. "C:" or "C:/")
  if (/^[a-z]:$/u.test(lower)) {
    return true;
  }

  // Windows system directories (e.g. "C:/Windows", "C:/Windows/System32", "C:/Program Files")
  const winMatch = /^[a-z]:\/([^/]+)(?:\/|$)/u.exec(lower);
  if (winMatch) {
    const firstSegment = winMatch[1]!;
    if (FORBIDDEN_WINDOWS_SEGMENTS.has(firstSegment)) {
      return true;
    }
  }

  // macOS gives each user a private temp area under /var/folders; it is the
  // user's own space, not the system's.
  if (/^(?:\/private)?\/var\/folders\/[^/]+\/[^/]+\/./u.test(lower)) {
    return false;
  }

  // Unix system roots
  if (FORBIDDEN_UNIX_ROOTS.has(lower)) {
    return true;
  }
  for (const root of FORBIDDEN_UNIX_ROOTS) {
    if (root !== "/" && lower.startsWith(`${root}/`)) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that a user-provided local path is an absolute, existing local
 * directory or file without relative traversal segments and outside protected
 * operating-system roots.
 */
export function assertSafeLocalPath(
  rawPath: string,
  expectedKind: "directory" | "file",
): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new ProjectSettingsStoreError(
      "A local path is required.",
      "invalid_path",
    );
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes("\0") || /[\r\n]/u.test(trimmed)) {
    throw new ProjectSettingsStoreError(
      "Path contains invalid characters.",
      "invalid_path",
    );
  }

  // Reject relative paths and explicit parent-directory traversal segments.
  if (!isAbsolute(trimmed)) {
    throw new ProjectSettingsStoreError(
      "Linked paths must be absolute local paths.",
      "invalid_path",
    );
  }
  const rawSegments = trimmed.replace(/\\/gu, "/").split("/");
  if (rawSegments.some((segment) => segment === "..")) {
    throw new ProjectSettingsStoreError(
      "Linked paths cannot contain relative traversal segments ('..').",
      "invalid_path",
    );
  }

  // Reject UNC network shares.
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    throw new ProjectSettingsStoreError(
      "Network UNC paths cannot be linked.",
      "invalid_path",
    );
  }

  const resolved = resolve(trimmed);
  if (isSystemRootPath(resolved)) {
    throw new ProjectSettingsStoreError(
      `Refusing to link protected system path: ${resolved}`,
      "system_root_rejected",
    );
  }

  let canonical: string;
  try {
    // Reject symlinks at the link target itself if they point to a system root.
    lstatSync(resolved);
    canonical = realpathSync.native(resolved);
  } catch {
    throw new ProjectSettingsStoreError(
      `Local path does not exist: ${trimmed}`,
      "not_found",
    );
  }

  if (isSystemRootPath(canonical)) {
    throw new ProjectSettingsStoreError(
      `Refusing to link protected system path: ${canonical}`,
      "system_root_rejected",
    );
  }

  const stats = statSync(canonical);
  if (expectedKind === "directory" && !stats.isDirectory()) {
    throw new ProjectSettingsStoreError(
      `Expected a directory, but path is not a directory: ${trimmed}`,
      "invalid_path",
    );
  }
  if (expectedKind === "file" && !stats.isFile()) {
    throw new ProjectSettingsStoreError(
      `Expected a file, but path is not a regular file: ${trimmed}`,
      "invalid_path",
    );
  }

  return canonical;
}

function emptySettings(projectId: string, nowIso: string): ProjectSettingsV1 {
  return {
    instructions: "",
    linkedFiles: [],
    linkedFolders: [],
    projectId,
    updatedAt: nowIso,
  };
}

function sanitizeOptionalId(
  value: string | null | undefined,
  existing: string | undefined,
): string | undefined {
  if (value === undefined) return existing;
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 200);
}

function parseLinkedItem(value: unknown): ProjectLinkedPathV1 | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.path !== "string" ||
    typeof value.label !== "string" ||
    typeof value.addedAt !== "string"
  ) {
    return undefined;
  }
  return {
    addedAt: value.addedAt,
    id: value.id,
    label: value.label,
    path: value.path,
  };
}

function parseProjectSettings(
  projectId: string,
  value: unknown,
): ProjectSettingsV1 | undefined {
  if (!isRecord(value) || typeof value.instructions !== "string") {
    return undefined;
  }
  const linkedFolders = Array.isArray(value.linkedFolders)
    ? value.linkedFolders
        .map(parseLinkedItem)
        .filter((item): item is ProjectLinkedPathV1 => item !== undefined)
    : [];
  const linkedFiles = Array.isArray(value.linkedFiles)
    ? value.linkedFiles
        .map(parseLinkedItem)
        .filter((item): item is ProjectLinkedPathV1 => item !== undefined)
    : [];
  return {
    instructions: value.instructions,
    linkedFiles,
    linkedFolders,
    ...(typeof value.linkedMailAccountId === "string" &&
    value.linkedMailAccountId.trim()
      ? { linkedMailAccountId: value.linkedMailAccountId.trim() }
      : {}),
    ...(typeof value.preferredModelId === "string" &&
    value.preferredModelId.trim()
      ? { preferredModelId: value.preferredModelId.trim() }
      : {}),
    ...(typeof value.preferredRouteId === "string" &&
    value.preferredRouteId.trim()
      ? { preferredRouteId: value.preferredRouteId.trim() }
      : {}),
    projectId,
    updatedAt:
      typeof value.updatedAt === "string"
        ? value.updatedAt
        : new Date(0).toISOString(),
  };
}

/**
 * Persisted JSON store for per-project instructions, default model/route,
 * linked personal email account, and live local folder/file links.
 */
export class ProjectSettingsStore {
  readonly #filePath: string;
  readonly #now: () => Date;

  constructor(options: ProjectSettingsStoreOptionsV1) {
    if (!options.filePath || !options.filePath.trim()) {
      throw new ProjectSettingsStoreError(
        "Project settings store filePath is required.",
        "invalid_path",
      );
    }
    this.#filePath = options.filePath;
    this.#now = options.now ?? (() => new Date());
  }

  get(projectId: string): ProjectSettingsV1 {
    const id = normalizeProjectId(projectId);
    const all = this.#loadAll();
    return all[id] ?? emptySettings(id, new Date(0).toISOString());
  }

  listAll(): readonly ProjectSettingsV1[] {
    const all = this.#loadAll();
    return Object.values(all);
  }

  save(projectId: string, patch: ProjectSettingsPatchV1): ProjectSettingsV1 {
    const id = normalizeProjectId(projectId);
    const all = this.#loadAll();
    const current = all[id] ?? emptySettings(id, this.#now().toISOString());
    const instructions =
      patch.instructions !== undefined
        ? patch.instructions
            .replace(/\r\n/gu, "\n")
            .slice(0, MAX_INSTRUCTIONS_CHARS)
        : current.instructions;
    const preferredModelId = sanitizeOptionalId(
      patch.preferredModelId,
      current.preferredModelId,
    );
    const preferredRouteId = sanitizeOptionalId(
      patch.preferredRouteId,
      current.preferredRouteId,
    );
    const linkedMailAccountId = sanitizeOptionalId(
      patch.linkedMailAccountId,
      current.linkedMailAccountId,
    );

    const next: ProjectSettingsV1 = {
      instructions,
      linkedFiles: current.linkedFiles,
      linkedFolders: current.linkedFolders,
      ...(linkedMailAccountId !== undefined ? { linkedMailAccountId } : {}),
      ...(preferredModelId !== undefined ? { preferredModelId } : {}),
      ...(preferredRouteId !== undefined ? { preferredRouteId } : {}),
      projectId: id,
      updatedAt: this.#now().toISOString(),
    };

    all[id] = next;
    this.#saveAll(all);
    return next;
  }

  addLinkedFolder(
    projectId: string,
    input: ProjectLinkedPathInputV1,
  ): ProjectSettingsV1 {
    const id = normalizeProjectId(projectId);
    const canonical = assertSafeLocalPath(input.path, "directory");
    const all = this.#loadAll();
    const nowIso = this.#now().toISOString();
    const current = all[id] ?? emptySettings(id, nowIso);

    const existing = current.linkedFolders.find(
      (item) => item.path.toLowerCase() === canonical.toLowerCase(),
    );
    if (existing) {
      return current;
    }
    if (current.linkedFolders.length >= MAX_LINKED_ITEMS) {
      throw new ProjectSettingsStoreError(
        `A project can have at most ${MAX_LINKED_ITEMS} linked folders.`,
        "invalid_path",
      );
    }

    const label = (
      input.label?.trim() ||
      basename(canonical) ||
      canonical
    ).slice(0, MAX_LABEL_CHARS);

    const entry: ProjectLinkedPathV1 = {
      addedAt: nowIso,
      id: `folder_${randomUUID().slice(0, 12)}`,
      label,
      path: canonical,
    };

    const next: ProjectSettingsV1 = {
      ...current,
      linkedFolders: [...current.linkedFolders, entry],
      updatedAt: nowIso,
    };
    all[id] = next;
    this.#saveAll(all);
    return next;
  }

  removeLinkedFolder(projectId: string, linkId: string): ProjectSettingsV1 {
    const id = normalizeProjectId(projectId);
    const all = this.#loadAll();
    const nowIso = this.#now().toISOString();
    const current = all[id] ?? emptySettings(id, nowIso);
    const filtered = current.linkedFolders.filter((item) => item.id !== linkId);
    if (filtered.length === current.linkedFolders.length) {
      return current;
    }
    const next: ProjectSettingsV1 = {
      ...current,
      linkedFolders: filtered,
      updatedAt: nowIso,
    };
    all[id] = next;
    this.#saveAll(all);
    return next;
  }

  addLinkedFile(
    projectId: string,
    input: ProjectLinkedPathInputV1,
  ): ProjectSettingsV1 {
    const id = normalizeProjectId(projectId);
    const canonical = assertSafeLocalPath(input.path, "file");
    const all = this.#loadAll();
    const nowIso = this.#now().toISOString();
    const current = all[id] ?? emptySettings(id, nowIso);

    const existing = current.linkedFiles.find(
      (item) => item.path.toLowerCase() === canonical.toLowerCase(),
    );
    if (existing) {
      return current;
    }
    if (current.linkedFiles.length >= MAX_LINKED_ITEMS) {
      throw new ProjectSettingsStoreError(
        `A project can have at most ${MAX_LINKED_ITEMS} linked files.`,
        "invalid_path",
      );
    }

    const label = (
      input.label?.trim() ||
      basename(canonical) ||
      canonical
    ).slice(0, MAX_LABEL_CHARS);

    const entry: ProjectLinkedPathV1 = {
      addedAt: nowIso,
      id: `file_${randomUUID().slice(0, 12)}`,
      label,
      path: canonical,
    };

    const next: ProjectSettingsV1 = {
      ...current,
      linkedFiles: [...current.linkedFiles, entry],
      updatedAt: nowIso,
    };
    all[id] = next;
    this.#saveAll(all);
    return next;
  }

  removeLinkedFile(projectId: string, linkId: string): ProjectSettingsV1 {
    const id = normalizeProjectId(projectId);
    const all = this.#loadAll();
    const nowIso = this.#now().toISOString();
    const current = all[id] ?? emptySettings(id, nowIso);
    const filtered = current.linkedFiles.filter((item) => item.id !== linkId);
    if (filtered.length === current.linkedFiles.length) {
      return current;
    }
    const next: ProjectSettingsV1 = {
      ...current,
      linkedFiles: filtered,
      updatedAt: nowIso,
    };
    all[id] = next;
    this.#saveAll(all);
    return next;
  }

  #loadAll(): Record<string, ProjectSettingsV1> {
    if (!existsSync(this.#filePath)) {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#filePath, "utf8"));
    } catch {
      throw new ProjectSettingsStoreError(
        "Project settings store could not be read.",
        "storage_corrupted",
      );
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !isRecord(parsed.projects)
    ) {
      throw new ProjectSettingsStoreError(
        "Project settings store payload is invalid.",
        "storage_corrupted",
      );
    }
    const result: Record<string, ProjectSettingsV1> = {};
    for (const [key, value] of Object.entries(parsed.projects)) {
      const entry = parseProjectSettings(key, value);
      if (entry) {
        result[key] = entry;
      }
    }
    return result;
  }

  #saveAll(projects: Record<string, ProjectSettingsV1>): void {
    const dir = dirname(this.#filePath);
    mkdirSync(dir, { recursive: true });
    const payload: StoredFileV1 = {
      projects,
      version: 1,
    };
    const tempPath = join(
      dir,
      `.project-settings.${randomUUID().slice(0, 12)}.tmp`,
    );
    writeFileSync(tempPath, JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      renameSync(tempPath, this.#filePath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
  }
}
