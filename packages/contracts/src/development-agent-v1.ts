import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const DEVELOPMENT_AGENT_V1_CONTRACT_VERSION = "2026-08-23" as const;
export const DEVELOPMENT_AGENT_POLICY_VERSION =
  "development-agent-founder-alpha-v1" as const;

export type DevelopmentOperationKindV1 =
  "create_file" | "delete_file" | "read_file" | "replace_file" | "write_file";
export type DevelopmentRunStageV1 =
  | "queued"
  | "preflight"
  | "awaiting_egress_consent"
  | "planning"
  | "awaiting_sensitive_path_approval"
  | "implementing"
  | "validating"
  | "independent_review"
  | "repairing"
  | "final_validation"
  | "handoff_ready"
  | "awaiting_founder_publication"
  | "completed"
  | "failed"
  | "cancelled";
export type DevelopmentModelRoleV1 = "implementer" | "reviewer";
export type DevelopmentValidationRecipeNameV1 =
  | "repo.desktop_playwright"
  | "repo.package_windows"
  | "repo.pnpm_check"
  | "repo.targeted_tests";

export interface DevelopmentRepositoryGrantV1 {
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly expiresAt: string;
  readonly grantId: string;
  readonly repositoryFingerprint: string;
  readonly repositoryId: string;
  readonly scope: CanonicalScopeV2;
}

export interface DevelopmentWorktreeV1 {
  readonly baseCommit: string;
  readonly branchName: string;
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly grantId: string;
  readonly repositoryId: string;
  readonly taskId: string;
  readonly worktreeId: string;
}

export interface DevelopmentPlanStepV1 {
  readonly expectedFiles: readonly string[];
  readonly id: string;
  readonly objective: string;
  readonly sensitive: boolean;
  readonly validationRecipes: readonly DevelopmentValidationRecipeNameV1[];
}

export interface DevelopmentPlanV1 {
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly objective: string;
  readonly planHash: string;
  readonly repositoryId: string;
  readonly steps: readonly DevelopmentPlanStepV1[];
  readonly taskId: string;
  readonly worktreeId: string;
}

export interface DevelopmentFileMutationV1 {
  readonly content?: string;
  readonly expectedSha256?: string;
  readonly operation: Exclude<DevelopmentOperationKindV1, "read_file">;
  readonly relativePath: string;
}

export interface DevelopmentOperationV1 {
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly idempotencyKey: string;
  readonly mutation?: DevelopmentFileMutationV1;
  readonly operation: DevelopmentOperationKindV1;
  readonly relativePath: string;
  readonly requestHash: string;
  readonly taskId: string;
  readonly worktreeId: string;
}

export interface DevelopmentValidationRecipeV1 {
  readonly allowedEnvironment: readonly string[];
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly maximumOutputBytes: number;
  readonly name: DevelopmentValidationRecipeNameV1;
  readonly timeoutMs: number;
}

export interface DevelopmentValidationResultV1 {
  readonly completedAt: string;
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly outputHash: string;
  readonly recipe: DevelopmentValidationRecipeNameV1;
  readonly status: "cancelled" | "failed" | "passed" | "timed_out";
  readonly taskId: string;
  readonly worktreeId: string;
}

export interface DevelopmentModelQualificationV1 {
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly endpointPolicyDigest: string;
  readonly modelFamily: string;
  readonly profileId: string;
  readonly role: DevelopmentModelRoleV1;
}

export interface DevelopmentReviewFindingV1 {
  readonly claim: string;
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly findingId: string;
  readonly impact: string;
  readonly relativePath: string;
  readonly severity: "critical" | "high" | "low" | "medium";
  readonly startLine: number;
  readonly suggestedVerification: string;
}

export interface DevelopmentHandoffV1 {
  readonly branchName: string;
  readonly changedFiles: readonly string[];
  readonly completedAt: string;
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly diffHash: string;
  readonly findings: readonly DevelopmentReviewFindingV1[];
  readonly repositoryId: string;
  readonly status: "blocked" | "ready_for_founder";
  readonly taskId: string;
  readonly validationResults: readonly DevelopmentValidationResultV1[];
  readonly worktreeId: string;
}

export interface DevelopmentEgressConsentV1 {
  readonly classification: "confidential" | "internal";
  readonly consentId: string;
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly endpointOrigin: string;
  readonly endpointPolicyDigest: string;
  readonly expiresAt: string;
  readonly grantId: string;
  readonly modelFamily: string;
  readonly policyVersion: typeof DEVELOPMENT_AGENT_POLICY_VERSION;
  readonly profileId: string;
  readonly purpose: "development_source";
  readonly retentionPolicy: "zero_retention";
  readonly revokedAt?: string;
  readonly scope: CanonicalScopeV2;
  readonly sourceSnapshotHash: string;
}

export interface PublishDevelopmentBranchV1 {
  readonly branchName: string;
  readonly contractVersion: typeof DEVELOPMENT_AGENT_V1_CONTRACT_VERSION;
  readonly diffHash: string;
  readonly handoffHash: string;
  readonly repositoryId: string;
  readonly taskId: string;
  readonly worktreeId: string;
}

export function assertDevelopmentRepositoryGrantV1(
  value: unknown,
): asserts value is DevelopmentRepositoryGrantV1 {
  const item = record(value, "Development repository grant");
  assertExactKeys(
    item,
    [
      "contractVersion",
      "expiresAt",
      "grantId",
      "repositoryFingerprint",
      "repositoryId",
      "scope",
    ],
    "Development repository grant",
  );
  version(item.contractVersion);
  assertIdentifier(item.grantId, "Development grant id");
  assertIdentifier(item.repositoryId, "Development repository id");
  assertSha256(
    item.repositoryFingerprint,
    "Development repository fingerprint",
  );
  assertTimestamp(item.expiresAt, "Development grant expiry");
  assertCanonicalScopeV2(item.scope);
}

export function assertDevelopmentWorktreeV1(
  value: unknown,
): asserts value is DevelopmentWorktreeV1 {
  const item = record(value, "Development worktree");
  assertExactKeys(
    item,
    [
      "baseCommit",
      "branchName",
      "contractVersion",
      "createdAt",
      "grantId",
      "repositoryId",
      "taskId",
      "worktreeId",
    ],
    "Development worktree",
  );
  version(item.contractVersion);
  gitCommit(item.baseCommit);
  branch(item.branchName);
  assertTimestamp(item.createdAt, "Development worktree createdAt");
  for (const key of [
    "grantId",
    "repositoryId",
    "taskId",
    "worktreeId",
  ] as const)
    assertIdentifier(item[key], `Development worktree ${key}`);
}

export function assertDevelopmentOperationV1(
  value: unknown,
): asserts value is DevelopmentOperationV1 {
  const item = record(value, "Development operation");
  assertExactKeys(
    item,
    [
      "contractVersion",
      "idempotencyKey",
      "mutation",
      "operation",
      "relativePath",
      "requestHash",
      "taskId",
      "worktreeId",
    ],
    "Development operation",
  );
  version(item.contractVersion);
  enumValue(
    item.operation,
    ["create_file", "delete_file", "read_file", "replace_file", "write_file"],
    "Development operation kind",
  );
  relativePath(item.relativePath);
  assertIdentifier(
    item.idempotencyKey,
    "Development operation idempotency key",
  );
  assertIdentifier(item.taskId, "Development operation task id");
  assertIdentifier(item.worktreeId, "Development operation worktree id");
  assertSha256(item.requestHash, "Development operation request hash");
  if (item.operation === "read_file") {
    if (item.mutation !== undefined)
      throw new TypeError("Read operation cannot carry a mutation.");
    return;
  }
  const mutation = record(item.mutation, "Development file mutation");
  assertExactKeys(
    mutation,
    ["content", "expectedSha256", "operation", "relativePath"],
    "Development file mutation",
  );
  if (
    mutation.operation !== item.operation ||
    mutation.relativePath !== item.relativePath
  )
    throw new TypeError("Mutation must match its development operation.");
  if (item.operation !== "create_file" && mutation.expectedSha256 === undefined)
    throw new TypeError("Existing-file mutation requires an optimistic hash.");
  if (mutation.expectedSha256 !== undefined)
    assertSha256(mutation.expectedSha256, "Development mutation expected hash");
  if (item.operation === "delete_file") {
    if (mutation.content !== undefined)
      throw new TypeError("Delete mutation cannot carry content.");
  } else if (
    typeof mutation.content !== "string" ||
    Buffer.byteLength(mutation.content, "utf8") > 1_048_576
  ) {
    throw new TypeError(
      "Development mutation content is invalid or oversized.",
    );
  }
}

export function assertDevelopmentValidationRecipeV1(
  value: unknown,
): asserts value is DevelopmentValidationRecipeV1 {
  const item = record(value, "Development validation recipe");
  assertExactKeys(
    item,
    [
      "allowedEnvironment",
      "contractVersion",
      "maximumOutputBytes",
      "name",
      "timeoutMs",
    ],
    "Development validation recipe",
  );
  version(item.contractVersion);
  enumValue(
    item.name,
    [
      "repo.desktop_playwright",
      "repo.package_windows",
      "repo.pnpm_check",
      "repo.targeted_tests",
    ],
    "Development validation recipe name",
  );
  for (const [name, limit] of [
    ["timeoutMs", item.timeoutMs],
    ["maximumOutputBytes", item.maximumOutputBytes],
  ] as const) {
    if (!Number.isSafeInteger(limit) || Number(limit) < 1)
      throw new TypeError(`Development validation ${name} is invalid.`);
  }
  if (
    !Array.isArray(item.allowedEnvironment) ||
    item.allowedEnvironment.length > 16
  )
    throw new TypeError(
      "Development validation environment allow-list is invalid.",
    );
  for (const name of item.allowedEnvironment)
    assertIdentifier(name, "Development validation environment name");
}

export function assertDevelopmentEgressConsentV1(
  value: unknown,
): asserts value is DevelopmentEgressConsentV1 {
  const item = record(value, "Development egress consent");
  assertExactKeys(
    item,
    [
      "classification",
      "consentId",
      "contractVersion",
      "endpointOrigin",
      "endpointPolicyDigest",
      "expiresAt",
      "grantId",
      "modelFamily",
      "policyVersion",
      "profileId",
      "purpose",
      "retentionPolicy",
      "revokedAt",
      "scope",
      "sourceSnapshotHash",
    ],
    "Development egress consent",
  );
  version(item.contractVersion);
  if (
    item.purpose !== "development_source" ||
    item.policyVersion !== DEVELOPMENT_AGENT_POLICY_VERSION ||
    item.retentionPolicy !== "zero_retention"
  )
    throw new TypeError(
      "Development egress consent purpose or policy is invalid.",
    );
  enumValue(
    item.classification,
    ["confidential", "internal"],
    "Development egress classification",
  );
  for (const key of ["consentId", "grantId", "profileId"] as const)
    assertIdentifier(item[key], `Development egress ${key}`);
  if (typeof item.modelFamily !== "string" || !item.modelFamily.trim())
    throw new TypeError("Development egress model family is invalid.");
  assertSha256(item.endpointPolicyDigest, "Development egress endpoint digest");
  assertSha256(
    item.sourceSnapshotHash,
    "Development egress source snapshot hash",
  );
  if (typeof item.endpointOrigin !== "string")
    throw new TypeError("Development egress endpoint origin is invalid.");
  const endpoint = new URL(item.endpointOrigin);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.origin !== item.endpointOrigin ||
    endpoint.username ||
    endpoint.password
  )
    throw new TypeError("Development egress endpoint origin is invalid.");
  assertTimestamp(item.expiresAt, "Development egress expiry");
  if (item.revokedAt !== undefined)
    assertTimestamp(item.revokedAt, "Development egress revocation");
  assertCanonicalScopeV2(item.scope);
}

export function assertPublishDevelopmentBranchV1(
  value: unknown,
): asserts value is PublishDevelopmentBranchV1 {
  const item = record(value, "Development publication");
  assertExactKeys(
    item,
    [
      "branchName",
      "contractVersion",
      "diffHash",
      "handoffHash",
      "repositoryId",
      "taskId",
      "worktreeId",
    ],
    "Development publication",
  );
  version(item.contractVersion);
  branch(item.branchName);
  assertSha256(item.diffHash, "Development publication diff hash");
  assertSha256(item.handoffHash, "Development publication handoff hash");
  for (const key of ["repositoryId", "taskId", "worktreeId"] as const)
    assertIdentifier(item[key], `Development publication ${key}`);
}

function relativePath(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 4_096 ||
    value.includes("\0") ||
    /^(?:[A-Za-z]:|[\\/])/u.test(value)
  )
    throw new TypeError("Development path must be relative.");
  const parts = value.split(/[\\/]/u);
  if (
    parts.some(
      (part) => !part || part === "." || part === ".." || part.includes(":"),
    )
  )
    throw new TypeError("Development path is unsafe.");
  if (parts.some((part) => part.toLocaleLowerCase("en-US") === ".git"))
    throw new TypeError("Development operations cannot access .git.");
}

function branch(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^codex\/[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/u.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock")
  )
    throw new TypeError("Development branch name is invalid.");
}
function gitCommit(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{40}$/u.test(value))
    throw new TypeError("Development base commit is invalid.");
}
function enumValue(
  value: unknown,
  allowed: readonly string[],
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !allowed.includes(value))
    throw new TypeError(`${label} is invalid.`);
}
function version(value: unknown): void {
  if (value !== DEVELOPMENT_AGENT_V1_CONTRACT_VERSION)
    throw new TypeError("Unsupported development-agent contract.");
}
function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object.`);
  return value;
}
