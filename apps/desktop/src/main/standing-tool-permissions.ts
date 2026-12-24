import { randomUUID } from "node:crypto";

import type { ToolWriteRequestV1 } from "./connector-tools.js";

export type StandingToolName =
  | "browser.type"
  | "code.network_process"
  | "code.network_run"
  | "gmail.create_draft"
  | "outlook.create_draft";

export type StandingToolPermission = {
  readonly id: string;
  readonly resource: string;
  readonly toolName: StandingToolName;
};

const TOOLS = new Set<string>([
  "browser.type",
  "code.network_process",
  "code.network_run",
  "gmail.create_draft",
  "outlook.create_draft",
]);

function toolName(value: unknown): StandingToolName {
  if (typeof value !== "string" || !TOOLS.has(value))
    throw new TypeError("This action does not support standing permission.");
  return value as StandingToolName;
}

function normaliseResource(tool: StandingToolName, value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 320 ||
    /[\p{Cc}]/u.test(value)
  ) {
    throw new TypeError("Invalid permission target.");
  }
  const resource = value.trim();
  if (tool === "browser.type") {
    const url = new URL(resource);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new TypeError(
        "Enter an HTTPS site origin, such as https://example.com.",
      );
    }
    return url.origin;
  }
  if (tool.startsWith("code.")) {
    if (!/^ws_[a-z0-9_-]{1,80}$/iu.test(resource))
      throw new TypeError("Choose an existing Code workspace.");
    return resource;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(resource))
    throw new TypeError("Enter the connected mailbox address.");
  return resource.toLowerCase();
}

export function newStandingToolPermission(
  input: unknown,
): StandingToolPermission {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new TypeError("Invalid standing permission.");
  const record = input as Record<string, unknown>;
  const tool = toolName(record["toolName"]);
  return {
    id: `standing_${randomUUID()}`,
    resource: normaliseResource(tool, record["resource"]),
    toolName: tool,
  };
}

export function readStandingToolPermissions(
  value: readonly unknown[],
): StandingToolPermission[] {
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    const id = record["id"];
    if (typeof id !== "string" || !/^standing_[0-9a-f-]{36}$/u.test(id))
      return [];
    try {
      const tool = toolName(record["toolName"]);
      return [
        {
          id,
          resource: normaliseResource(tool, record["resource"]),
          toolName: tool,
        },
      ];
    } catch {
      return [];
    }
  });
}

export function standingToolPermissionMatches(
  permission: StandingToolPermission,
  request: ToolWriteRequestV1,
): boolean {
  if (
    request.requiresOneTimeApproval ||
    request.toolName !== permission.toolName
  )
    return false;
  switch (permission.toolName) {
    case "code.network_run":
    case "code.network_process":
      return (
        request.kind === permission.toolName &&
        request.scope?.operation === permission.toolName &&
        request.scope.workspaceId === permission.resource
      );
    case "browser.type":
      return (
        request.kind === "mcp.tool.call" &&
        request.payload["action"] === "browser.type_confidential" &&
        request.scope?.operation === permission.toolName &&
        request.scope.targetOrigin === permission.resource
      );
    case "gmail.create_draft":
      return (
        request.kind === "google.gmail.draft" &&
        request.standingPermissionAccount?.toLowerCase() === permission.resource
      );
    case "outlook.create_draft":
      return (
        request.kind === "microsoft.outlook.draft" &&
        request.standingPermissionAccount?.toLowerCase() === permission.resource
      );
  }
}
