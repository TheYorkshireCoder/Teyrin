import type { BuildEnvironmentV1, BuildKindV1, BuildPlatformV1 } from "./shared.js";
import {
  assertExactKeys,
  assertIdentifier,
  assertNonNegativeInteger,
  assertOneOf,
  assertText,
  assertTimestamp,
  requireRecord,
} from "./validation.js";

/*
 * A durable build operation.
 *
 * Both local and remote builds are represented here so the phone, the desktop
 * and a restarted main process see the same truth. A local build interrupted by
 * a restart is honestly marked "interrupted"; a remote EAS build keeps its
 * remote id and can be reconnected and polled to completion.
 */

export const BUILD_OPERATION_V1_CONTRACT_VERSION = "2026-12-07" as const;

export type BuildOperationStatusV1 =
  | "awaiting_reconciliation"
  | "cancelled"
  | "cancelling"
  | "failed"
  | "interrupted"
  | "queued"
  | "reconnecting"
  | "running"
  | "succeeded";

export type BuildOperationCostAccountingStateV1 =
  | "pending_reconciliation"
  | "provider_reported"
  | "reconciled"
  | "released_confirmed_no_charge"
  | "reserved";

export type BuildOperationStageV1 =
  | "building"
  | "cancelled"
  | "completed"
  | "downloading"
  | "failed"
  | "planning"
  | "queued"
  | "verifying";

export interface BuildOperationV1 {
  readonly actualCostUsdCents?: number;
  readonly applicationId?: string;
  readonly approvalManifestDigest?: string;
  readonly artifactIds: readonly string[];
  readonly authorisedCostUsdCents: number;
  readonly buildId?: string;
  readonly buildNumber: string;
  readonly buildProfile?: string;
  readonly commitSha: string;
  readonly configDigest?: string;
  readonly contractVersion: typeof BUILD_OPERATION_V1_CONTRACT_VERSION;
  readonly costAccountingState?: BuildOperationCostAccountingStateV1;
  readonly createdAt: string;
  readonly createdByOperation?: boolean;
  readonly destinationId?: string;
  readonly detail: string;
  readonly environment: BuildEnvironmentV1;
  readonly error?: string;
  readonly estimatedCostUsdCents: number;
  readonly finishedAt?: string;
  readonly kind: BuildKindV1;
  readonly operationId: string;
  readonly planFingerprint: string;
  readonly planId: string;
  readonly planSteps: readonly string[];
  readonly platform: BuildPlatformV1;
  readonly profileId: string;
  readonly profileRevision: number;
  readonly projectId: string;
  readonly providerAccount?: string;
  readonly providerProjectId?: string;
  readonly providerReportedCostUsdCents?: number;
  readonly reconciledActualCostUsdCents?: number;
  readonly remoteBuildId?: string;
  readonly reservedCostUsdCents?: number;
  readonly stage: BuildOperationStageV1;
  readonly status: BuildOperationStatusV1;
  readonly stepCount: number;
  readonly stepIndex: number;
  readonly stepLabel: string;
  readonly track?: string;
  readonly updatedAt: string;
  readonly version: string;
  readonly workspaceId: string;
}

export interface CreateBuildOperationInputV1 {
  readonly applicationId?: string;
  readonly approvalManifestDigest?: string;
  readonly authorisedCostUsdCents: number;
  readonly buildProfile?: string;
  readonly configDigest?: string;
  readonly providerAccount?: string;
  readonly providerProjectId?: string;
  readonly planFingerprint: string;
  readonly planSteps: readonly string[];
  readonly profileRevision: number;
  readonly destinationId?: string;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly createdAt: string;
  readonly estimatedCostUsdCents: number;
  readonly kind: BuildKindV1;
  readonly operationId: string;
  readonly planId: string;
  readonly platform: BuildPlatformV1;
  readonly profileId: string;
  readonly projectId: string;
  readonly reservedCostUsdCents?: number;
  readonly stepCount: number;
  readonly track?: string;
  readonly version: string;
  readonly workspaceId: string;
  readonly environment: BuildEnvironmentV1;
}

export function createBuildOperation(
  input: CreateBuildOperationInputV1,
): BuildOperationV1 {
  const reservedCostUsdCents =
    input.environment === "local"
      ? 0
      : (input.reservedCostUsdCents ??
        Math.max(input.estimatedCostUsdCents, input.authorisedCostUsdCents));
  const operation: BuildOperationV1 = {
    artifactIds: [],
    ...(input.applicationId ? { applicationId: input.applicationId } : {}),
    ...(input.approvalManifestDigest
      ? { approvalManifestDigest: input.approvalManifestDigest }
      : {}),
    authorisedCostUsdCents: input.authorisedCostUsdCents,
    ...(input.buildProfile ? { buildProfile: input.buildProfile } : {}),
    buildNumber: input.buildNumber,
    commitSha: input.commitSha,
    ...(input.configDigest ? { configDigest: input.configDigest } : {}),
    contractVersion: BUILD_OPERATION_V1_CONTRACT_VERSION,
    costAccountingState:
      input.environment === "local" ? "reconciled" : "reserved",
    createdAt: input.createdAt,
    ...(input.destinationId ? { destinationId: input.destinationId } : {}),
    detail:
      input.environment === "remote_eas"
        ? "Remote EAS build queued."
        : "Build queued.",
    environment: input.environment,
    estimatedCostUsdCents: input.estimatedCostUsdCents,
    kind: input.kind,
    operationId: input.operationId,
    planFingerprint: input.planFingerprint,
    planId: input.planId,
    planSteps: [...input.planSteps],
    platform: input.platform,
    profileId: input.profileId,
    profileRevision: input.profileRevision,
    projectId: input.projectId,
    ...(input.providerAccount ? { providerAccount: input.providerAccount } : {}),
    ...(input.providerProjectId
      ? { providerProjectId: input.providerProjectId }
      : {}),
    ...(input.environment === "local"
      ? { reconciledActualCostUsdCents: 0 }
      : {}),
    reservedCostUsdCents,
    stage: "queued",
    status: "queued",
    stepCount: input.stepCount,
    stepIndex: 0,
    stepLabel: "Queued",
    ...(input.track ? { track: input.track } : {}),
    updatedAt: input.createdAt,
    version: input.version,
    workspaceId: input.workspaceId,
  };
  assertBuildOperationV1(operation);
  return operation;
}

export function updateBuildOperation(
  operation: BuildOperationV1,
  patch: Partial<
    Pick<
      BuildOperationV1,
      | "actualCostUsdCents"
      | "applicationId"
      | "artifactIds"
      | "buildProfile"
      | "buildId"
      | "costAccountingState"
      | "createdByOperation"
      | "detail"
      | "error"
      | "finishedAt"
      | "providerAccount"
      | "providerProjectId"
      | "providerReportedCostUsdCents"
      | "reconciledActualCostUsdCents"
      | "remoteBuildId"
      | "reservedCostUsdCents"
      | "stage"
      | "status"
      | "stepCount"
      | "stepIndex"
      | "stepLabel"
      | "updatedAt"
    >
  >,
): BuildOperationV1 {
  const next: BuildOperationV1 = { ...operation, ...patch };
  assertBuildOperationV1(next);
  return next;
}

export function assertBuildOperationV1(
  value: unknown,
): asserts value is BuildOperationV1 {
  const record = requireRecord(value, "Build operation");
  assertExactKeys(
    record,
    [
      "actualCostUsdCents",
      "applicationId",
      "approvalManifestDigest",
      "artifactIds",
      "authorisedCostUsdCents",
      "buildId",
      "buildNumber",
      "buildProfile",
      "commitSha",
      "configDigest",
      "contractVersion",
      "costAccountingState",
      "createdAt",
      "createdByOperation",
      "destinationId",
      "detail",
      "environment",
      "error",
      "estimatedCostUsdCents",
      "finishedAt",
      "kind",
      "operationId",
      "planFingerprint",
      "planId",
      "planSteps",
      "platform",
      "profileId",
      "profileRevision",
      "projectId",
      "providerAccount",
      "providerProjectId",
      "providerReportedCostUsdCents",
      "reconciledActualCostUsdCents",
      "remoteBuildId",
      "reservedCostUsdCents",
      "stage",
      "status",
      "stepCount",
      "stepIndex",
      "stepLabel",
      "track",
      "updatedAt",
      "version",
      "workspaceId",
    ],
    "Build operation",
  );
  if (record["contractVersion"] !== BUILD_OPERATION_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported build-operation contract.");
  }
  for (const key of [
    "operationId",
    "planId",
    "profileId",
    "projectId",
    "workspaceId",
  ] as const) {
    assertIdentifier(record[key], `Build operation ${key}`);
  }
  if (
    typeof record["commitSha"] !== "string" ||
    !/^[a-f0-9]{7,40}$/u.test(record["commitSha"])
  ) {
    throw new TypeError("Build operation commit is invalid.");
  }
  assertText(record["version"], "Build operation version", 64);
  if (
    typeof record["planFingerprint"] !== "string" ||
    !/^[a-f0-9]{16,64}$/u.test(record["planFingerprint"])
  ) {
    throw new TypeError("Build operation plan fingerprint is invalid.");
  }
  if (!Array.isArray(record["planSteps"])) {
    throw new TypeError("Build operation plan steps are invalid.");
  }
  for (const step of record["planSteps"]) {
    assertText(step, "Build operation plan step", 2_000);
  }
  if (
    typeof record["profileRevision"] !== "number" ||
    !Number.isSafeInteger(record["profileRevision"]) ||
    record["profileRevision"] < 1
  ) {
    throw new TypeError("Build operation profile revision is invalid.");
  }
  assertText(record["buildNumber"], "Build operation build number", 64);
  assertText(record["detail"], "Build operation detail", 2_000, true);
  assertText(record["stepLabel"], "Build operation step label", 300, true);
  if (record["error"] !== undefined) {
    assertText(record["error"], "Build operation error", 2_000);
  }
  if (record["destinationId"] !== undefined) {
    assertIdentifier(record["destinationId"], "Build operation destination id");
  }
  if (record["track"] !== undefined) {
    assertText(record["track"], "Build operation track", 64);
  }
  if (record["buildId"] !== undefined) {
    assertIdentifier(record["buildId"], "Build operation build id");
  }
  for (const key of [
    "applicationId",
    "buildProfile",
    "providerAccount",
    "providerProjectId",
  ] as const) {
    if (record[key] !== undefined) {
      assertText(record[key], `Build operation ${key}`, 255);
    }
  }
  if (record["remoteBuildId"] !== undefined) {
    assertText(record["remoteBuildId"], "Remote build id", 200);
  }
  assertTimestamp(record["createdAt"], "Build operation createdAt");
  assertTimestamp(record["updatedAt"], "Build operation updatedAt");
  if (record["finishedAt"] !== undefined) {
    assertTimestamp(record["finishedAt"], "Build operation finishedAt");
  }
  assertOneOf(
    record["environment"],
    ["github_actions", "local", "remote_eas", "store_ci"],
    "Build operation environment",
  );
  assertOneOf(
    record["platform"],
    ["android", "ios", "linux", "macos", "web", "windows"],
    "Build operation platform",
  );
  assertOneOf(
    record["kind"],
    ["debug", "preview", "release", "production", "test"],
    "Build operation kind",
  );
  assertOneOf(
    record["status"],
    [
      "awaiting_reconciliation",
      "cancelled",
      "cancelling",
      "failed",
      "interrupted",
      "queued",
      "reconnecting",
      "running",
      "succeeded",
    ],
    "Build operation status",
  );
  assertOneOf(
    record["stage"],
    [
      "building",
      "cancelled",
      "completed",
      "downloading",
      "failed",
      "planning",
      "queued",
      "verifying",
    ],
    "Build operation stage",
  );
  assertNonNegativeInteger(record["stepIndex"], "Build operation step index");
  assertNonNegativeInteger(record["stepCount"], "Build operation step count");
  assertNonNegativeInteger(
    record["estimatedCostUsdCents"],
    "Build operation estimated cost",
  );
  assertNonNegativeInteger(
    record["authorisedCostUsdCents"],
    "Build operation authorised cost",
  );
  if (record["actualCostUsdCents"] !== undefined) {
    assertNonNegativeInteger(
      record["actualCostUsdCents"],
      "Build operation actual cost",
    );
  }
  if (record["reservedCostUsdCents"] !== undefined) {
    assertNonNegativeInteger(
      record["reservedCostUsdCents"],
      "Build operation reserved cost",
    );
  }
  if (record["providerReportedCostUsdCents"] !== undefined) {
    assertNonNegativeInteger(
      record["providerReportedCostUsdCents"],
      "Build operation provider reported cost",
    );
  }
  if (record["reconciledActualCostUsdCents"] !== undefined) {
    assertNonNegativeInteger(
      record["reconciledActualCostUsdCents"],
      "Build operation reconciled actual cost",
    );
  }
  if (record["costAccountingState"] !== undefined) {
    assertOneOf(
      record["costAccountingState"],
      [
        "pending_reconciliation",
        "provider_reported",
        "reconciled",
        "released_confirmed_no_charge",
        "reserved",
      ],
      "Build operation cost accounting state",
    );
    if (
      record["costAccountingState"] === "reconciled" &&
      record["environment"] !== "local" &&
      record["reconciledActualCostUsdCents"] === undefined &&
      record["actualCostUsdCents"] === undefined
    ) {
      throw new TypeError(
        "A reconciled remote build operation requires reconciledActualCostUsdCents.",
      );
    }
  }
  if (
    record["approvalManifestDigest"] !== undefined &&
    (typeof record["approvalManifestDigest"] !== "string" ||
      !/^[a-f0-9]{64}$/u.test(record["approvalManifestDigest"]))
  ) {
    throw new TypeError("Build operation approval manifest digest is invalid.");
  }
  if (
    record["configDigest"] !== undefined &&
    (typeof record["configDigest"] !== "string" ||
      !/^[a-f0-9]{64}$/u.test(record["configDigest"]))
  ) {
    throw new TypeError("Build operation config digest is invalid.");
  }
  if (
    record["createdByOperation"] !== undefined &&
    typeof record["createdByOperation"] !== "boolean"
  ) {
    throw new TypeError("Build operation ownership flag is invalid.");
  }
  if (!Array.isArray(record["artifactIds"])) {
    throw new TypeError("Build operation artifacts are invalid.");
  }
  for (const id of record["artifactIds"]) {
    assertIdentifier(id, "Build operation artifact id");
  }
  if (
    record["status"] === "succeeded" &&
    (record["finishedAt"] === undefined ||
      record["artifactIds"].length === 0)
  ) {
    throw new TypeError(
      "A succeeded build operation requires finishedAt and an artifact.",
    );
  }
  if (
    record["status"] === "failed" &&
    (record["finishedAt"] === undefined || record["error"] === undefined)
  ) {
    throw new TypeError("A failed build operation requires finishedAt and error.");
  }
}

/** Terminal states never resume. */
export function isTerminalBuildOperation(
  operation: BuildOperationV1,
): boolean {
  return ["cancelled", "failed", "interrupted", "succeeded"].includes(
    operation.status,
  );
}

/**
 * Conservative cloud expenditure attributable to one operation.
 *
 * Unknown expenditure is NEVER undercounted as $0: until actual cost is
 * explicitly reconciled (or confirmed zero because no remote request was ever
 * accepted), the operation counts at the maximum of its reservation, estimate,
 * authorised ceiling, and any provider-reported figure.
 */
export function conservativeOperationCostUsdCents(
  operation: BuildOperationV1,
): number {
  if (operation.environment === "local") return 0;
  if (operation.costAccountingState === "released_confirmed_no_charge") {
    return 0;
  }
  if (operation.costAccountingState === "reconciled") {
    const actual =
      operation.reconciledActualCostUsdCents ?? operation.actualCostUsdCents;
    if (actual !== undefined) return actual;
  }
  return Math.max(
    operation.reservedCostUsdCents ?? 0,
    operation.estimatedCostUsdCents,
    operation.authorisedCostUsdCents,
    operation.providerReportedCostUsdCents ?? 0,
  );
}
