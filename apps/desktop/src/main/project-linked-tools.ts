import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type {
  DataClassification,
  JsonObject,
  SourceCitation,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import type {
  ProjectLinkedPathV1,
  ProjectSettingsStore,
} from "./project-settings-store.js";

const LINKED_CLASSIFICATION: DataClassification = "confidential";
const DEFAULT_MAX_RESULT_BYTES = 32_000;
const MAX_READ_BYTES = 128 * 1024;
const MAX_LISTED_FILES_PER_FOLDER = 200;
const MAX_WALK_DEPTH = 10;

const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

const EXCLUDED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
]);

export interface ProjectLinkedToolsContextV1 {
  readonly maxResultBytes?: number;
  readonly projectId: string;
  readonly store: ProjectSettingsStore;
  readonly workingFolder?: ProjectLinkedPathV1;
}

/**
 * Returns true if a filename or path segment refers to a secret/credential
 * file that must never be listed or read by project-linked tools.
 */
export function isSecretFilename(nameOrPath: string): boolean {
  const normalized = nameOrPath.replace(/\\/gu, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (
      lower === ".env" ||
      lower.startsWith(".env.") ||
      lower.endsWith(".pem") ||
      lower.endsWith(".key") ||
      lower.endsWith(".p12") ||
      lower.endsWith(".pfx") ||
      lower.endsWith(".jks") ||
      lower === "id_rsa" ||
      lower === "id_ed25519" ||
      lower === "id_ecdsa" ||
      lower === "id_dsa" ||
      lower === ".npmrc" ||
      lower === ".netrc" ||
      lower === "credentials.json" ||
      lower.endsWith(".v1.enc")
    ) {
      return true;
    }
  }
  return false;
}

function isContainedWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../")) {
    return false;
  }
  return true;
}

/**
 * Builds read-only chat tools for live local folders and files linked to a
 * project. Returns `[]` if the project has no linked folders or files.
 */
export function buildProjectLinkedTools(
  context: ProjectLinkedToolsContextV1,
): readonly TrustedChatToolV1[] {
  const loadSettings = () => {
    const settings = context.store.get(context.projectId);
    const workingFolder = context.workingFolder;
    if (
      !workingFolder ||
      settings.linkedFolders.some(
        (folder) => folder.path === workingFolder.path,
      )
    )
      return settings;
    return {
      ...settings,
      linkedFolders: [...settings.linkedFolders, workingFolder],
    };
  };
  const initial = loadSettings();
  if (initial.linkedFolders.length === 0 && initial.linkedFiles.length === 0) {
    return [];
  }

  const maxResultBytes = context.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;

  const listLinkedTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "List all local folders (including a bounded listing of up to 200 files per folder) and individual local files linked to this project. Use the returned link IDs and relative paths with project.read_linked.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          link_id: {
            description:
              "Optional linked folder ID or label to list only that folder.",
            maxLength: 200,
            minLength: 1,
            type: "string",
          },
        },
        type: "object",
      },
      name: "project.list_linked",
    },
    deriveResultClassification: (record) =>
      record.classification ?? LINKED_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: "Listing linked project files…",
    maxResultBytes,
    name: "project.list_linked",
    async execute(args, signal): Promise<TrustedChatToolResultV1> {
      const filterId = optionalStringArg(args, "link_id", 200);
      const settings = loadSettings();
      const sections: string[] = [];

      const folders = filterId
        ? settings.linkedFolders.filter(
            (folder) =>
              folder.id === filterId ||
              folder.label.toLowerCase() === filterId.toLowerCase(),
          )
        : settings.linkedFolders;

      const files = filterId
        ? settings.linkedFiles.filter(
            (file) =>
              file.id === filterId ||
              file.label.toLowerCase() === filterId.toLowerCase(),
          )
        : settings.linkedFiles;

      if (folders.length === 0 && files.length === 0) {
        return {
          classification: LINKED_CLASSIFICATION,
          content: filterId
            ? `No linked folder or file matched "${filterId}".`
            : "No local folders or files are linked to this project.",
          status: "success",
        };
      }

      if (folders.length > 0) {
        sections.push("## Linked Folders");
        for (const folder of folders) {
          if (signal?.aborted) {
            throw new Error("Aborted");
          }
          const listing = await listFolderBounded(folder, signal);
          if (listing.error) {
            sections.push(
              `- [${folder.label}] id=${folder.id} (unavailable: ${listing.error})`,
            );
            continue;
          }
          const header = `- [${folder.label}] id=${folder.id} (${listing.files.length} file${listing.files.length === 1 ? "" : "s"}${listing.truncated ? `, capped at ${MAX_LISTED_FILES_PER_FOLDER}` : ""})`;
          const fileLines = listing.files.map((relPath) => `  - ${relPath}`);
          sections.push(
            fileLines.length > 0
              ? `${header}\n${fileLines.join("\n")}`
              : header,
          );
        }
      }

      if (files.length > 0) {
        sections.push("## Linked Files");
        for (const file of files) {
          if (isSecretFilename(file.path) || isSecretFilename(file.label)) {
            sections.push(
              `- [${file.label}] id=${file.id} (blocked: secret file)`,
            );
            continue;
          }
          try {
            const info = await stat(file.path);
            sections.push(
              `- [${file.label}] id=${file.id} (${info.size} bytes)`,
            );
          } catch {
            sections.push(`- [${file.label}] id=${file.id} (unavailable)`);
          }
        }
      }

      let content = sections.join("\n\n");
      if (Buffer.byteLength(content, "utf8") > maxResultBytes - 64) {
        content = `${truncateUtf8(content, maxResultBytes - 84)}\n[cut to fit]`;
      }

      return {
        classification: LINKED_CLASSIFICATION,
        content,
        status: "success",
      };
    },
  };

  const readLinkedTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "Read a linked project file directly (by link_id) or a file inside a linked project folder (by link_id + relative_path). Strictly contained to granted folders and blocks secret files (.env, *.pem, *.key). Maximum 128 KB per read.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          link_id: {
            description:
              "The ID or label of the linked folder or linked file from project.list_linked.",
            maxLength: 200,
            minLength: 1,
            type: "string",
          },
          relative_path: {
            description:
              "Relative path inside a linked folder (required when link_id refers to a linked folder).",
            maxLength: 1000,
            minLength: 1,
            type: "string",
          },
        },
        required: ["link_id"],
        type: "object",
      },
      name: "project.read_linked",
    },
    deriveResultClassification: (record) =>
      record.classification ?? LINKED_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: "Reading linked file…",
    maxResultBytes,
    name: "project.read_linked",
    async execute(args, signal): Promise<TrustedChatToolResultV1> {
      if (signal?.aborted) {
        throw new Error("Aborted");
      }
      const linkQuery = requiredStringArg(args, "link_id", 200);
      const relativePath = optionalStringArg(args, "relative_path", 1000);
      const settings = loadSettings();

      const matchedFile = settings.linkedFiles.find(
        (item) =>
          item.id === linkQuery ||
          item.label.toLowerCase() === linkQuery.toLowerCase(),
      );
      if (matchedFile) {
        if (relativePath) {
          throw new Error(
            `"${matchedFile.label}" is a linked file, not a folder; omit relative_path.`,
          );
        }
        const safePath = await resolveContainedLinkedFile(matchedFile);
        const read = await readBoundedFile(safePath, MAX_READ_BYTES);
        return formatReadResult({
          displayName: matchedFile.label,
          linkId: matchedFile.id,
          maxResultBytes,
          read,
          relLabel: basename(safePath),
        });
      }

      const matchedFolder = settings.linkedFolders.find(
        (item) =>
          item.id === linkQuery ||
          item.label.toLowerCase() === linkQuery.toLowerCase(),
      );
      if (!matchedFolder) {
        throw new Error(
          `No linked folder or file matched "${linkQuery}". Use project.list_linked to see available links.`,
        );
      }
      if (!relativePath) {
        throw new Error(
          `relative_path is required when reading from linked folder "${matchedFolder.label}".`,
        );
      }

      const safePath = await resolveContainedFolderFile(
        matchedFolder,
        relativePath,
      );
      const read = await readBoundedFile(safePath, MAX_READ_BYTES);
      return formatReadResult({
        displayName: `${matchedFolder.label}/${relativePath.replace(/\\/gu, "/")}`,
        linkId: matchedFolder.id,
        maxResultBytes,
        read,
        relLabel: relativePath.replace(/\\/gu, "/"),
      });
    },
  };

  return [listLinkedTool, readLinkedTool];
}

async function listFolderBounded(
  folder: ProjectLinkedPathV1,
  signal?: AbortSignal,
): Promise<{
  readonly error?: string;
  readonly files: readonly string[];
  readonly truncated: boolean;
}> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(folder.path);
    const info = await stat(canonicalRoot);
    if (!info.isDirectory()) {
      return { error: "not a directory", files: [], truncated: false };
    }
  } catch {
    return { error: "folder not accessible", files: [], truncated: false };
  }

  const results: string[] = [];
  let truncated = false;

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (truncated || depth > MAX_WALK_DEPTH) return;
    if (signal?.aborted) return;

    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (truncated) return;
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory() && EXCLUDED_DIRS.has(lower)) {
        continue;
      }
      if (isSecretFilename(entry.name)) {
        continue;
      }

      const fullPath = join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        // Only follow symlinks if they stay strictly inside canonicalRoot;
        // skip directories to avoid cycles.
        try {
          const resolved = await realpath(fullPath);
          if (!isContainedWithinRoot(canonicalRoot, resolved)) {
            continue;
          }
          const targetStat = await stat(resolved);
          if (!targetStat.isFile() || isSecretFilename(resolved)) {
            continue;
          }
          if (results.length >= MAX_LISTED_FILES_PER_FOLDER) {
            truncated = true;
            return;
          }
          results.push(relative(canonicalRoot, fullPath).replace(/\\/gu, "/"));
        } catch {
          continue;
        }
        continue;
      }

      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (results.length >= MAX_LISTED_FILES_PER_FOLDER) {
          truncated = true;
          return;
        }
        results.push(relative(canonicalRoot, fullPath).replace(/\\/gu, "/"));
      }
    }
  }

  await walk(canonicalRoot, 0);
  return { files: results, truncated };
}

async function resolveContainedLinkedFile(
  linkedFile: ProjectLinkedPathV1,
): Promise<string> {
  if (isSecretFilename(linkedFile.path) || isSecretFilename(linkedFile.label)) {
    throw new Error(`Refusing to read secret file "${linkedFile.label}".`);
  }
  // Reject symlinks at the linked path itself before resolving so a swapped
  // link is caught even when its resolved target would look plausible.
  const linkInfo = await lstat(linkedFile.path);
  if (linkInfo.isSymbolicLink()) {
    throw new Error(
      `Refusing to read "${linkedFile.label}" because its resolved path changed (symbolic link).`,
    );
  }
  const canonical = await realpath(linkedFile.path);
  if (isSecretFilename(canonical)) {
    throw new Error(`Refusing to read secret file "${linkedFile.label}".`);
  }
  // Ensure neither the linked path nor any ancestor directory was swapped with a symlink.
  if (
    resolve(canonical).toLowerCase() !== resolve(linkedFile.path).toLowerCase()
  ) {
    throw new Error(
      `Refusing to read "${linkedFile.label}" because its resolved path changed.`,
    );
  }
  const info = await stat(canonical);
  if (!info.isFile()) {
    throw new Error(`Linked file "${linkedFile.label}" is not a regular file.`);
  }
  return canonical;
}

async function resolveContainedFolderFile(
  folder: ProjectLinkedPathV1,
  relativePath: string,
): Promise<string> {
  const normalized = relativePath.replace(/\\/gu, "/").trim();
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/u.test(normalized) ||
    isAbsolute(relativePath)
  ) {
    throw new Error(
      `Refusing unsafe path "${relativePath}" outside linked folder "${folder.label}".`,
    );
  }

  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "." || seg === "..")
  ) {
    throw new Error(
      `Refusing path traversal "${relativePath}" in linked folder "${folder.label}".`,
    );
  }

  if (
    segments.some((seg) => EXCLUDED_DIRS.has(seg.toLowerCase())) ||
    isSecretFilename(normalized)
  ) {
    throw new Error(
      `Refusing to read protected or secret file "${relativePath}".`,
    );
  }

  const canonicalRoot = await realpath(folder.path);
  let cursor = canonicalRoot;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    if (!isContainedWithinRoot(canonicalRoot, cursor)) {
      throw new Error(
        `Refusing path escaping linked folder "${folder.label}".`,
      );
    }
    const linkStat = await lstat(cursor);
    if (linkStat.isSymbolicLink()) {
      const resolvedStep = await realpath(cursor);
      if (!isContainedWithinRoot(canonicalRoot, resolvedStep)) {
        throw new Error(
          `Refusing symlink escaping linked folder "${folder.label}".`,
        );
      }
    }
  }

  const canonicalTarget = await realpath(cursor);
  if (!isContainedWithinRoot(canonicalRoot, canonicalTarget)) {
    throw new Error(
      `Refusing resolved path escaping linked folder "${folder.label}".`,
    );
  }
  if (isSecretFilename(canonicalTarget)) {
    throw new Error(`Refusing to read secret file "${relativePath}".`);
  }

  const info = await stat(canonicalTarget);
  if (!info.isFile()) {
    throw new Error(`"${relativePath}" is not a regular file.`);
  }
  return canonicalTarget;
}

async function readBoundedFile(
  filePath: string,
  maxBytes: number,
): Promise<{
  readonly bytes: number;
  readonly content: string;
  readonly truncated: boolean;
}> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
    const truncated = bytesRead > maxBytes;
    const slice = buffer.subarray(0, Math.min(bytesRead, maxBytes));
    // Reject obvious binary files containing NUL bytes.
    if (slice.includes(0)) {
      throw new Error(
        "File appears to be binary and cannot be read as UTF-8 text.",
      );
    }
    return {
      bytes: slice.byteLength,
      content: slice.toString("utf8"),
      truncated,
    };
  } finally {
    await handle.close();
  }
}

function formatReadResult(input: {
  readonly displayName: string;
  readonly linkId: string;
  readonly maxResultBytes: number;
  readonly read: {
    readonly bytes: number;
    readonly content: string;
    readonly truncated: boolean;
  };
  readonly relLabel: string;
}): TrustedChatToolResultV1 {
  const digest = (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex");
  const key = `${input.linkId}:${input.relLabel}`;
  const citation: SourceCitation = {
    checksum: digest(input.read.content),
    classification: LINKED_CLASSIFICATION,
    locator: `teyrin-linked://${encodeURIComponent(input.linkId)}/${encodeURIComponent(input.relLabel)}`,
    permissionStatus: "active",
    sourceId: `linked.${digest(key).slice(0, 16)}`,
    title: input.displayName.slice(0, 500),
    versionId: `v.${digest(input.read.content).slice(0, 16)}`,
  };

  let content =
    `[source:${citation.sourceId}] [Linked: ${input.displayName}]\n\n` +
    `${input.read.content}${input.read.truncated ? "\n\n[file truncated at 128 KB]" : ""}`;

  if (Buffer.byteLength(content, "utf8") > input.maxResultBytes - 64) {
    content = `${truncateUtf8(content, input.maxResultBytes - 84)}\n[cut to fit]`;
  }

  return {
    citations: [citation],
    classification: LINKED_CLASSIFICATION,
    content,
    status: "success",
  };
}

function requiredStringArg(
  value: JsonObject,
  key: string,
  maxLength: number,
): string {
  const candidate = value[key];
  if (
    typeof candidate !== "string" ||
    !candidate.trim() ||
    candidate.length > maxLength
  ) {
    throw new TypeError(`Tool argument ${key} is invalid.`);
  }
  return candidate.trim();
}

function optionalStringArg(
  value: JsonObject,
  key: string,
  maxLength: number,
): string | undefined {
  return value[key] === undefined
    ? undefined
    : requiredStringArg(value, key, maxLength);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end -= 64;
  }
  return text.slice(0, Math.max(0, end));
}
