/** Canonical contracts for fixed, isolated sandbox recipes. */
export const SANDBOX_CONTRACT_VERSION = "2026-08-11" as const;

export type SandboxEgressMode = "none";
export type SandboxRecipeName = "document.text-normalise-v1";

export interface SandboxScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
}

export interface SandboxExecutionRequest {
  readonly contractVersion: typeof SANDBOX_CONTRACT_VERSION;
  readonly egress: SandboxEgressMode;
  readonly idempotencyKey: string;
  readonly inputText: string;
  readonly recipe: SandboxRecipeName;
  readonly scope: SandboxScope;
  readonly taskId: string;
}

export interface SandboxFileChange {
  readonly path: "normalised.txt";
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface SandboxExecutionResult {
  readonly agentVersion: string;
  readonly commandAudit: readonly [SandboxRecipeName];
  readonly fileChanges: readonly [SandboxFileChange];
  readonly outputText: string;
  readonly recipe: SandboxRecipeName;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rejects anything that could become an untyped command or host path. */
export function assertSandboxExecutionRequest(
  value: unknown,
): asserts value is SandboxExecutionRequest {
  if (!isRecord(value))
    throw new TypeError("Sandbox request must be an object.");
  if (value.contractVersion !== SANDBOX_CONTRACT_VERSION) {
    throw new TypeError("Unsupported sandbox contract version.");
  }
  if (value.recipe !== "document.text-normalise-v1") {
    throw new TypeError("Unsupported sandbox recipe.");
  }
  if (value.egress !== "none") {
    throw new TypeError("Sandbox egress must be none for this recipe.");
  }
  for (const key of ["idempotencyKey", "inputText", "taskId"] as const) {
    if (typeof value[key] !== "string" || value[key].length === 0) {
      throw new TypeError(`Sandbox request ${key} must be a non-empty string.`);
    }
  }
  if (!isRecord(value.scope))
    throw new TypeError("Sandbox scope must be an object.");
  for (const key of ["tenantId", "userId", "workspaceId"] as const) {
    if (typeof value.scope[key] !== "string" || value.scope[key].length === 0) {
      throw new TypeError(`Sandbox scope ${key} must be a non-empty string.`);
    }
  }
  for (const forbidden of [
    "command",
    "environment",
    "executable",
    "mount",
    "path",
  ] as const) {
    if (forbidden in value) {
      throw new TypeError(`Sandbox request must not contain ${forbidden}.`);
    }
  }
}
