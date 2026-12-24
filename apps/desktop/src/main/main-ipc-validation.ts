import { isAbsolute } from "node:path";

import type {
  ProjectMutationRequestV1,
  SourceCitation,
  WorkspaceFileImportRequestV1,
  WorkspaceMutationRequestV1,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  ApprovalDecisionKindV1,
  ApprovalGrantEffectV1,
  ApprovalResourceScopeV1,
} from "./approval-broker.js";
import { assertServerInput, type McpServerInputV1 } from "./mcp-hub.js";

export function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("An object was expected.");
  }
  return value as Record<string, unknown>;
}

export function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`A ${label} was expected.`);
  }
  return value;
}

export function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][\w.-]{0,127}$/u.test(value)) {
    throw new TypeError(`A ${label} identifier was expected.`);
  }
  return value;
}

export function requireApprovalDecision(
  value: unknown,
): ApprovalDecisionKindV1 {
  if (
    value === "allow_once" ||
    value === "allow_session" ||
    value === "allow_pattern" ||
    value === "always_allow" ||
    value === "deny" ||
    value === "deny_session"
  ) {
    return value;
  }
  throw new TypeError("Invalid approval decision.");
}

export function optionalApprovalGrantEffect(
  value: unknown,
): ApprovalGrantEffectV1 | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "allow" || value === "deny") return value;
  throw new TypeError("Invalid approval grant effect.");
}

export function optionalApprovalScope(
  value: unknown,
  label: string,
): ApprovalResourceScopeV1 | undefined {
  if (value === undefined || value === null) return undefined;
  const record = requireRecord(value);
  const out: {
    argumentPattern?: string;
    expiresAt?: string;
    maxUses?: number;
    operation?: string;
    permittedDomains?: readonly string[];
    projectId?: string;
    targetBranch?: string;
    targetOrigin?: string;
    workspaceId?: string;
    worktreePath?: string;
  } = {};
  for (const key of [
    "argumentPattern",
    "expiresAt",
    "operation",
    "projectId",
    "targetBranch",
    "targetOrigin",
    "workspaceId",
    "worktreePath",
  ] as const) {
    const raw = record[key];
    if (raw === undefined || raw === null) continue;
    if (
      typeof raw !== "string" ||
      raw.trim().length === 0 ||
      raw.length > 512
    ) {
      throw new TypeError(`Invalid ${label}.${key}.`);
    }
    out[key] = raw.trim();
  }
  if (record["maxUses"] !== undefined && record["maxUses"] !== null) {
    const parsedMax = optionalPositiveLimit(record["maxUses"], 10_000);
    if (parsedMax !== undefined) out.maxUses = parsedMax;
  }
  if (
    record["permittedDomains"] !== undefined &&
    record["permittedDomains"] !== null
  ) {
    if (
      !Array.isArray(record["permittedDomains"]) ||
      record["permittedDomains"].length > 64
    ) {
      throw new TypeError(`Invalid ${label}.permittedDomains.`);
    }
    out.permittedDomains = record["permittedDomains"].map((entry) => {
      if (
        typeof entry !== "string" ||
        entry.trim().length === 0 ||
        entry.length > 256
      ) {
        throw new TypeError(`Invalid ${label}.permittedDomains entry.`);
      }
      return entry.trim();
    });
  }
  return out;
}

export function optionalPositiveLimit(
  value: unknown,
  maximum: number,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw new TypeError(`Limit must be between 1 and ${maximum}.`);
  }
  return value;
}

export interface ChatCancellationV1 {
  readonly attemptId: string;
  readonly cancelCapability: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly runId: string;
  readonly streamId: string;
  readonly taskId: string;
}

export function isChatCancellation(
  value: unknown,
): value is ChatCancellationV1 {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 7 &&
    [
      "attemptId",
      "conversationId",
      "requestId",
      "runId",
      "streamId",
      "taskId",
    ].every((key) =>
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(
        String((value as Record<string, unknown>)[key] ?? ""),
      ),
    ) &&
    typeof (value as { cancelCapability?: unknown }).cancelCapability ===
      "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(
      (value as { cancelCapability: string }).cancelCapability,
    )
  );
}

export function boundedChatProjectionText(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= 65_536) return value;
  let end = 65_536;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

export function isSourceCitation(value: unknown): value is SourceCitation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["checksum"] === "string" &&
    /^[a-f0-9]{64}$/.test(record["checksum"]) &&
    typeof record["locator"] === "string" &&
    typeof record["sourceId"] === "string" &&
    typeof record["versionId"] === "string"
  );
}

export function isGenericProviderConfiguration(
  value: unknown,
): value is { endpoint: string; model: string } {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 2 &&
    typeof (value as { endpoint?: unknown }).endpoint === "string" &&
    typeof (value as { model?: unknown }).model === "string"
  );
}

export function isPrivateChatInput(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  const mode = (input as { privacyMode?: unknown }).privacyMode;
  return mode === "incognito" || mode === "vault";
}

export function googleConnectorIdentifier(
  value: unknown,
  key: "connectionId" | "grantId" | "resourceOptionId",
  label: string,
): string {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length > 2 ||
    Object.keys(value).some(
      (candidate) =>
        !["connectionId", "grantId", "resourceOptionId"].includes(candidate),
    )
  ) {
    throw new TypeError(`${label} request is invalid.`);
  }
  const identifier = (value as Record<string, unknown>)[key];
  if (
    typeof identifier !== "string" ||
    !/^[A-Za-z0-9._:-]{1,512}$/u.test(identifier)
  ) {
    throw new TypeError(`${label} identifier is invalid.`);
  }
  return identifier;
}

export function developerResourceIdentifier(
  value: unknown,
  key: "accountId" | "organisationSlug" | "projectRef" | "projectSlug",
  label: string,
): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || typeof record[key] !== "string") {
    throw new TypeError(`${label} is invalid.`);
  }
  const identifier = record[key].trim();
  if (!/^[A-Za-z0-9_-]{3,128}$/.test(identifier)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return identifier;
}

export function assertWorkspaceMutation(
  value: unknown,
): asserts value is WorkspaceMutationRequestV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Workspace mutation is invalid.");
  }
  const allowed = new Set([
    "expectedRevision",
    "idempotencyKey",
    "name",
    "workspaceId",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TypeError(`Workspace mutation must not contain ${key}.`);
    }
  }
  const record = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(record.expectedRevision) ||
    (record.expectedRevision as number) < 1 ||
    typeof record.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record.idempotencyKey) ||
    (record.workspaceId !== undefined &&
      (typeof record.workspaceId !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record.workspaceId))) ||
    (record.name !== undefined && typeof record.name !== "string")
  ) {
    throw new TypeError("Workspace mutation is invalid.");
  }
}

export function assertProjectMutation(
  value: unknown,
): asserts value is ProjectMutationRequestV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Project mutation is invalid.");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) =>
        ![
          "expectedRevision",
          "idempotencyKey",
          "name",
          "parentProjectId",
          "projectId",
        ].includes(key),
    ) ||
    !Number.isInteger(record["expectedRevision"]) ||
    Number(record["expectedRevision"]) < 1 ||
    typeof record["idempotencyKey"] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record["idempotencyKey"])
  ) {
    throw new TypeError("Project mutation is invalid.");
  }
  if (
    record["projectId"] !== undefined &&
    (typeof record["projectId"] !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record["projectId"]))
  ) {
    throw new TypeError("Project identifier is invalid.");
  }
  if (record["parentProjectId"] !== undefined) {
    requireIdentifier(record["parentProjectId"], "parent project");
  }
  if (
    record["name"] !== undefined &&
    (typeof record["name"] !== "string" ||
      record["name"].trim().length < 1 ||
      record["name"].trim().length > 80 ||
      /\p{C}/u.test(record["name"]))
  ) {
    throw new TypeError("Project name is invalid.");
  }
}

/** File types the picker offers; the bytes are still checked on import. */
export const PICKER_EXTENSIONS = [
  "csv",
  "docx",
  "jpeg",
  "jpg",
  "json",
  "log",
  "md",
  "pdf",
  "png",
  "pptx",
  "py",
  "ts",
  "tsx",
  "js",
  "txt",
  "webp",
  "xlsx",
  "xml",
  "yaml",
  "yml",
] as const;

/** The renderer's MCP server form, checked field by field in main. */
export function assertMcpServerRequest(value: unknown): McpServerInputV1 {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("MCP server settings are invalid.");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      ![
        "args",
        "command",
        "cwd",
        "env",
        "headers",
        "name",
        "transport",
        "url",
      ].includes(key)
    )
      throw new TypeError(`MCP server settings must not contain ${key}.`);
  }
  return { ...assertServerInput(record as unknown as McpServerInputV1) };
}

export function assertDroppedFileRequest(value: unknown): {
  readonly path: string;
  readonly request: WorkspaceFileImportRequestV1;
} {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Dropped file import is invalid.");
  const { path, ...request } = value as Record<string, unknown>;
  if (
    typeof path !== "string" ||
    path.length > 4_096 ||
    path.includes(String.fromCharCode(0)) ||
    !isAbsolute(path)
  )
    throw new TypeError("Dropped file import is invalid.");
  assertWorkspaceFilePickerRequest(request);
  return { path, request };
}

export function assertWorkspaceFilePickerRequest(
  value: unknown,
): asserts value is WorkspaceFileImportRequestV1 {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Workspace file import is invalid.");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "conversationId" && key !== "destination")
      throw new TypeError(`Workspace file import must not contain ${key}.`);
  }
  if (
    (record.destination !== "chat_only" &&
      record.destination !== "workspace_knowledge") ||
    (record.conversationId !== undefined &&
      (typeof record.conversationId !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record.conversationId))) ||
    (record.destination === "workspace_knowledge" &&
      record.conversationId !== undefined)
  )
    throw new TypeError("Workspace file import is invalid.");
}

export function assertWorkspaceFileDeleteRequest(
  value: unknown,
): asserts value is { readonly fileId: string } {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !("fileId" in value) ||
    typeof value.fileId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.fileId)
  )
    throw new TypeError("Workspace file deletion is invalid.");
}

export function isConfigurationInput(
  value: unknown,
): value is { clientId: string; tenantId: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every(
      (key) => key === "clientId" || key === "tenantId",
    ) &&
    "clientId" in value &&
    typeof value.clientId === "string" &&
    "tenantId" in value &&
    typeof value.tenantId === "string"
  );
}

export function assertConnectionId(value: unknown): asserts value is string {
  if (typeof value !== "string") {
    throw new TypeError("Microsoft connection identifier is invalid.");
  }
}

export function isRootSelection(value: unknown): value is {
  connectionId: string;
  providerObjectId: string;
  selected: boolean;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "connectionId" in value &&
    typeof value.connectionId === "string" &&
    "providerObjectId" in value &&
    typeof value.providerObjectId === "string" &&
    "selected" in value &&
    typeof value.selected === "boolean"
  );
}

export function isEvidenceSearch(value: unknown): value is {
  connectionId: string;
  limit: number;
  query: string;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "connectionId" in value &&
    typeof value.connectionId === "string" &&
    "limit" in value &&
    typeof value.limit === "number" &&
    "query" in value &&
    typeof value.query === "string"
  );
}

export function isEvidenceSourceOpen(value: unknown): value is {
  connectionId: string;
  sourceId: string;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "connectionId" in value &&
    typeof value.connectionId === "string" &&
    "sourceId" in value &&
    typeof value.sourceId === "string"
  );
}

export function isSharePointSiteSearch(value: unknown): value is {
  connectionId: string;
  query: string;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "connectionId" in value &&
    typeof value.connectionId === "string" &&
    "query" in value &&
    typeof value.query === "string"
  );
}

export function isSharePointDriveDiscovery(value: unknown): value is {
  connectionId: string;
  siteProviderObjectId: string;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "connectionId" in value &&
    typeof value.connectionId === "string" &&
    "siteProviderObjectId" in value &&
    typeof value.siteProviderObjectId === "string"
  );
}
