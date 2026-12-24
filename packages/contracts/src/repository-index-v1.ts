import type {
  EvidenceGraphEdgeV1,
  EvidenceGraphNodeV1,
} from "./developer-evidence-v1.js";
import {
  assertEvidenceGraphEdgeV1,
  assertEvidenceGraphNodeV1,
} from "./developer-evidence-v1.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const REPOSITORY_INDEX_V1_CONTRACT_VERSION = "2026-08-14" as const;
export const REPOSITORY_INDEX_V1_RECIPE = "repository.index-v1" as const;

const LANGUAGES = [
  "c",
  "cpp",
  "csharp",
  "css",
  "go",
  "html",
  "java",
  "javascript",
  "json",
  "markdown",
  "python",
  "rust",
  "shell",
  "sql",
  "text",
  "typescript",
  "yaml",
] as const;
const SYMBOL_KINDS = [
  "class",
  "constant",
  "function",
  "interface",
  "method",
  "type",
] as const;
const WARNING_CODES = [
  "chunk_budget",
  "file_budget",
  "graph_budget",
  "input_incomplete",
  "metadata_only",
  "symbol_budget",
  "unsupported_language",
] as const;

export type RepositoryIndexLanguageV1 = (typeof LANGUAGES)[number];
export type RepositorySymbolKindV1 = (typeof SYMBOL_KINDS)[number];
export type RepositoryIndexWarningCodeV1 = (typeof WARNING_CODES)[number];

export interface RepositoryIndexLimitsV1 {
  readonly maximumChunkBytes: number;
  readonly maximumChunks: number;
  readonly maximumFiles: number;
  readonly maximumInputBytes: number;
  readonly maximumSymbols: number;
  readonly timeoutMs: number;
}

export interface RepositoryIndexInputFileV1 {
  readonly contentBase64?: string;
  readonly evidenceId: string;
  readonly locatorHash: string;
  readonly mode: string;
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly type: "blob" | "commit";
}

export interface RepositoryIndexRequestV1 {
  readonly contractVersion: typeof REPOSITORY_INDEX_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly egress: "none";
  readonly files: readonly RepositoryIndexInputFileV1[];
  readonly limits: RepositoryIndexLimitsV1;
  readonly recipe: typeof REPOSITORY_INDEX_V1_RECIPE;
  readonly scope: CanonicalScopeV2;
  readonly snapshotId: string;
}

export interface RepositoryIndexedFileV1 {
  readonly evidenceId: string;
  readonly language: RepositoryIndexLanguageV1;
  readonly locatorHash: string;
  readonly metadataOnly: boolean;
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface RepositoryChunkV1 {
  readonly endLine: number;
  readonly evidenceId: string;
  readonly id: string;
  readonly path: string;
  readonly sha256: string;
  readonly startLine: number;
  readonly text: string;
}

export interface RepositorySymbolV1 {
  readonly evidenceId: string;
  readonly endLine: number;
  readonly id: string;
  readonly kind: RepositorySymbolKindV1;
  readonly language: RepositoryIndexLanguageV1;
  readonly name: string;
  readonly path: string;
  readonly startLine: number;
}

export interface RepositoryIndexWarningV1 {
  readonly code: RepositoryIndexWarningCodeV1;
  readonly count: number;
}

export interface RepositoryIndexResultV1 {
  readonly chunks: readonly RepositoryChunkV1[];
  readonly contractVersion: typeof REPOSITORY_INDEX_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly edges: readonly EvidenceGraphEdgeV1[];
  readonly files: readonly RepositoryIndexedFileV1[];
  readonly inputManifestHash: string;
  readonly manifestHash: string;
  readonly nodes: readonly EvidenceGraphNodeV1[];
  readonly recipe: typeof REPOSITORY_INDEX_V1_RECIPE;
  readonly scope: CanonicalScopeV2;
  readonly snapshotId: string;
  readonly symbols: readonly RepositorySymbolV1[];
  readonly truncated: boolean;
  readonly warnings: readonly RepositoryIndexWarningV1[];
  readonly workerVersion: string;
}

export function assertRepositoryIndexRequestV1(
  value: unknown,
): asserts value is RepositoryIndexRequestV1 {
  if (!isRecord(value))
    throw new TypeError("Repository index request is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "createdAt",
      "egress",
      "files",
      "limits",
      "recipe",
      "scope",
      "snapshotId",
    ],
    "Repository index request",
  );
  if (
    value.contractVersion !== REPOSITORY_INDEX_V1_CONTRACT_VERSION ||
    value.recipe !== REPOSITORY_INDEX_V1_RECIPE ||
    value.egress !== "none"
  ) {
    throw new TypeError("Repository index recipe and egress are fixed.");
  }
  assertTimestamp(value.createdAt, "Repository index createdAt");
  assertCanonicalScopeV2(value.scope, "Repository index scope");
  assertIdentifier(value.snapshotId, "Repository index snapshotId");
  assertRepositoryIndexLimits(value.limits);
  if (!Array.isArray(value.files) || value.files.length > 20_000) {
    throw new TypeError("Repository index files exceed policy.");
  }
  let inputBytes = 0;
  for (const file of value.files) {
    assertRepositoryIndexInputFile(file);
    inputBytes +=
      typeof file.contentBase64 === "string"
        ? Buffer.byteLength(file.contentBase64, "utf8")
        : 0;
  }
  if (inputBytes > value.limits.maximumInputBytes * 2) {
    throw new TypeError("Repository index encoded input exceeds policy.");
  }
}

export function assertRepositoryIndexResultV1(
  value: unknown,
): asserts value is RepositoryIndexResultV1 {
  if (!isRecord(value))
    throw new TypeError("Repository index result is required.");
  assertExactKeys(
    value,
    [
      "chunks",
      "contractVersion",
      "createdAt",
      "edges",
      "files",
      "inputManifestHash",
      "manifestHash",
      "nodes",
      "recipe",
      "scope",
      "snapshotId",
      "symbols",
      "truncated",
      "warnings",
      "workerVersion",
    ],
    "Repository index result",
  );
  if (
    value.contractVersion !== REPOSITORY_INDEX_V1_CONTRACT_VERSION ||
    value.recipe !== REPOSITORY_INDEX_V1_RECIPE
  ) {
    throw new TypeError("Repository index result contract is unsupported.");
  }
  assertTimestamp(value.createdAt, "Repository index result createdAt");
  assertCanonicalScopeV2(value.scope, "Repository index result scope");
  assertIdentifier(value.snapshotId, "Repository index result snapshotId");
  assertSha256(value.inputManifestHash, "Repository index input manifest");
  assertSha256(value.manifestHash, "Repository index manifest");
  assertBoundedText(
    value.workerVersion,
    "Repository index worker version",
    120,
  );
  if (typeof value.truncated !== "boolean") {
    throw new TypeError("Repository index truncation flag is invalid.");
  }
  assertBoundedArray(value.files, 20_000, assertRepositoryIndexedFile);
  assertBoundedArray(value.symbols, 100_000, assertRepositorySymbol);
  assertBoundedArray(value.chunks, 100_000, assertRepositoryChunk);
  assertBoundedArray(value.nodes, 200_000, assertEvidenceGraphNodeV1);
  assertBoundedArray(value.edges, 300_000, assertEvidenceGraphEdgeV1);
  assertBoundedArray(value.warnings, 16, assertRepositoryWarning);
}

function assertRepositoryIndexLimits(
  value: unknown,
): asserts value is RepositoryIndexLimitsV1 {
  if (!isRecord(value))
    throw new TypeError("Repository index limits are required.");
  assertExactKeys(
    value,
    [
      "maximumChunkBytes",
      "maximumChunks",
      "maximumFiles",
      "maximumInputBytes",
      "maximumSymbols",
      "timeoutMs",
    ],
    "Repository index limits",
  );
  assertInteger(value.maximumChunkBytes, 512, 65_536, "maximumChunkBytes");
  assertInteger(value.maximumChunks, 1, 100_000, "maximumChunks");
  assertInteger(value.maximumFiles, 1, 20_000, "maximumFiles");
  assertInteger(value.maximumInputBytes, 1, 64_000_000, "maximumInputBytes");
  assertInteger(value.maximumSymbols, 1, 100_000, "maximumSymbols");
  assertInteger(value.timeoutMs, 100, 120_000, "timeoutMs");
}

function assertRepositoryIndexInputFile(
  value: unknown,
): asserts value is RepositoryIndexInputFileV1 {
  if (!isRecord(value))
    throw new TypeError("Repository index input file is required.");
  assertExactKeys(
    value,
    [
      "contentBase64",
      "evidenceId",
      "locatorHash",
      "mode",
      "path",
      "sha256",
      "sizeBytes",
      "type",
    ],
    "Repository index input file",
  );
  assertIdentifier(value.evidenceId, "Repository input evidenceId");
  assertSha256(value.locatorHash, "Repository input locatorHash");
  assertSha256(value.sha256, "Repository input sha256");
  assertBoundedText(value.mode, "Repository input mode", 12);
  assertRepositoryPath(value.path);
  assertInteger(
    value.sizeBytes,
    0,
    2_147_483_647,
    "Repository input sizeBytes",
  );
  if (value.type !== "blob" && value.type !== "commit") {
    throw new TypeError("Repository input type is invalid.");
  }
  if (value.contentBase64 !== undefined) {
    assertBoundedText(
      value.contentBase64,
      "Repository input content",
      12_000_000,
    );
    if (
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
        value.contentBase64,
      )
    ) {
      throw new TypeError("Repository input content is not canonical base64.");
    }
  }
}

function assertRepositoryIndexedFile(
  value: unknown,
): asserts value is RepositoryIndexedFileV1 {
  if (!isRecord(value)) throw new TypeError("Indexed file is required.");
  assertExactKeys(
    value,
    [
      "evidenceId",
      "language",
      "locatorHash",
      "metadataOnly",
      "path",
      "sha256",
      "sizeBytes",
    ],
    "Indexed file",
  );
  assertIdentifier(value.evidenceId, "Indexed file evidenceId");
  assertEnum(value.language, LANGUAGES, "Indexed file language");
  assertSha256(value.locatorHash, "Indexed file locatorHash");
  if (typeof value.metadataOnly !== "boolean")
    throw new TypeError("Indexed file metadataOnly is invalid.");
  assertRepositoryPath(value.path);
  assertSha256(value.sha256, "Indexed file sha256");
  assertInteger(value.sizeBytes, 0, 2_147_483_647, "Indexed file sizeBytes");
}

function assertRepositoryChunk(
  value: unknown,
): asserts value is RepositoryChunkV1 {
  if (!isRecord(value)) throw new TypeError("Repository chunk is required.");
  assertExactKeys(
    value,
    ["endLine", "evidenceId", "id", "path", "sha256", "startLine", "text"],
    "Repository chunk",
  );
  assertIdentifier(value.evidenceId, "Repository chunk evidenceId");
  assertIdentifier(value.id, "Repository chunk id");
  assertRepositoryPath(value.path);
  assertSha256(value.sha256, "Repository chunk sha256");
  assertInteger(value.startLine, 1, 10_000_000, "Repository chunk startLine");
  assertInteger(
    value.endLine,
    value.startLine,
    10_000_000,
    "Repository chunk endLine",
  );
  assertBoundedText(value.text, "Repository chunk text", 65_536);
}

function assertRepositorySymbol(
  value: unknown,
): asserts value is RepositorySymbolV1 {
  if (!isRecord(value)) throw new TypeError("Repository symbol is required.");
  assertExactKeys(
    value,
    [
      "endLine",
      "evidenceId",
      "id",
      "kind",
      "language",
      "name",
      "path",
      "startLine",
    ],
    "Repository symbol",
  );
  assertIdentifier(value.evidenceId, "Repository symbol evidenceId");
  assertIdentifier(value.id, "Repository symbol id");
  assertEnum(value.kind, SYMBOL_KINDS, "Repository symbol kind");
  assertEnum(value.language, LANGUAGES, "Repository symbol language");
  assertBoundedText(value.name, "Repository symbol name", 240);
  assertRepositoryPath(value.path);
  assertInteger(value.startLine, 1, 10_000_000, "Repository symbol startLine");
  assertInteger(
    value.endLine,
    value.startLine,
    10_000_000,
    "Repository symbol endLine",
  );
}

function assertRepositoryWarning(
  value: unknown,
): asserts value is RepositoryIndexWarningV1 {
  if (!isRecord(value))
    throw new TypeError("Repository index warning is required.");
  assertExactKeys(value, ["code", "count"], "Repository index warning");
  assertEnum(value.code, WARNING_CODES, "Repository warning code");
  assertInteger(value.count, 1, 1_000_000, "Repository warning count");
}

function assertBoundedArray<T>(
  value: unknown,
  maximum: number,
  assertItem: (item: unknown) => asserts item is T,
): asserts value is readonly T[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new TypeError("Repository index collection exceeds policy.");
  }
  value.forEach(assertItem);
}

function assertRepositoryPath(value: unknown): asserts value is string {
  assertBoundedText(value, "Repository path", 4_096);
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\u0000") ||
    value
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new TypeError("Repository path is not canonical.");
  }
}

function assertInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): asserts value is number {
  if (
    !Number.isInteger(value) ||
    (value as number) < minimum ||
    (value as number) > maximum
  ) {
    throw new TypeError(`${label} is outside policy.`);
  }
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function assertEnum<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  label: string,
): asserts value is T[number] {
  if (typeof value !== "string" || !allowed.includes(value as T[number])) {
    throw new TypeError(`${label} is invalid.`);
  }
}
