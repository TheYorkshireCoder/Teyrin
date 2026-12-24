import { randomUUID } from "node:crypto";
import {
  assertAttemptRecord,
  assertBoundedInteger,
  assertIsoTimestamp,
  assertNonEmptyString,
  assertNonNegativeFiniteNumber,
  assertOptionalNonEmptyString,
  assertOptionalRouteRef,
  assertOptionalStringArray,
  assertString,
  assertStringArray,
  assertVerificationCheck,
  isPlainRecord,
  normalizeRequiredFilePath,
  validateRequiredFiles,
  WorkPackageValidationError,
} from "./boundary.js";
import { isLocalOrchestratorRoute } from "./spend-guard.js";
import {
  DEFAULT_CLOUD_ESCALATIONS,
  DEFAULT_LOCAL_REPAIR_ATTEMPTS,
  DEFAULT_LOCAL_WORKER_MAX_WALL_CLOCK_MS,
  DEFAULT_MAX_WALL_CLOCK_MS,
  DEFAULT_TRUSTED_VERIFIER_ID,
  MAX_CLOUD_ESCALATIONS_HARD_LIMIT,
  MAX_LOCAL_REPAIR_ATTEMPTS_HARD_LIMIT,
  VALID_CLASSIFICATIONS,
  VALID_HANDOFF_STATUSES,
  VALID_MERGE_POLICIES,
  VALID_STAGES,
  WORK_PACKAGE_V1_SCHEMA_VERSION,
  type CreateWorkPackageV1Input,
  type OrchestratorAttemptRecordV1,
  type WorkPackageV1,
} from "./types.js";

export function assertWorkPackageV1(
  value: unknown,
): asserts value is WorkPackageV1 {
  if (!isPlainRecord(value)) {
    throw new WorkPackageValidationError("WorkPackageV1 must be an object.");
  }

  // 1. identity
  const identity = value["identity"];
  if (!isPlainRecord(identity)) {
    throw new WorkPackageValidationError(
      "WorkPackageV1.identity must be an object.",
    );
  }
  assertNonEmptyString(identity["workPackageId"], "identity.workPackageId");
  assertNonEmptyString(identity["taskId"], "identity.taskId");
  assertNonEmptyString(identity["runId"], "identity.runId");
  assertIsoTimestamp(identity["createdAt"], "identity.createdAt");
  if (identity["schemaVersion"] !== WORK_PACKAGE_V1_SCHEMA_VERSION) {
    throw new WorkPackageValidationError(
      `identity.schemaVersion must be "${WORK_PACKAGE_V1_SCHEMA_VERSION}".`,
    );
  }

  // 2. intent
  const intent = value["intent"];
  if (!isPlainRecord(intent)) {
    throw new WorkPackageValidationError(
      "WorkPackageV1.intent must be an object.",
    );
  }
  assertNonEmptyString(intent["goal"], "intent.goal");
  if (intent["ownerGoal"] !== undefined)
    assertNonEmptyString(intent["ownerGoal"], "intent.ownerGoal");
  assertString(intent["summary"], "intent.summary");
  assertStringArray(intent["acceptanceCriteria"], "intent.acceptanceCriteria");
  assertOptionalStringArray(intent["nonGoals"], "intent.nonGoals");
  assertOptionalStringArray(intent["targetFiles"], "intent.targetFiles");
  assertOptionalStringArray(intent["requiredFiles"], "intent.requiredFiles");
  if (Array.isArray(intent["requiredFiles"])) {
    for (const entry of intent["requiredFiles"]) {
      if (normalizeRequiredFilePath(entry) === undefined) {
        throw new WorkPackageValidationError(
          `intent.requiredFiles contains invalid path "${entry}".`,
        );
      }
    }
  }

  // 3. context
  const context = value["context"];
  if (!isPlainRecord(context)) {
    throw new WorkPackageValidationError(
      "WorkPackageV1.context must be an object.",
    );
  }
  assertOptionalNonEmptyString(context["projectId"], "context.projectId");
  assertNonEmptyString(context["workspaceId"], "context.workspaceId");
  assertNonEmptyString(context["baseBranch"], "context.baseBranch");
  assertString(context["baseHeadSha"], "context.baseHeadSha");
  assertString(context["worktreeBranch"], "context.worktreeBranch");
  assertString(context["worktreePath"], "context.worktreePath");
  if (
    typeof context["classification"] !== "string" ||
    !VALID_CLASSIFICATIONS.has(context["classification"])
  ) {
    throw new WorkPackageValidationError(
      "context.classification must be public, internal, confidential, or restricted.",
    );
  }
  assertStringArray(context["relevantFiles"], "context.relevantFiles");

  // 4. authority
  const authority = value["authority"];
  if (!isPlainRecord(authority)) {
    throw new WorkPackageValidationError(
      "WorkPackageV1.authority must be an object.",
    );
  }
  assertStringArray(authority["allowedTools"], "authority.allowedTools");
  assertStringArray(
    authority["workerWritablePaths"],
    "authority.workerWritablePaths",
  );
  assertStringArray(
    authority["verifierProtectedPaths"],
    "authority.verifierProtectedPaths",
  );
  assertOptionalStringArray(
    authority["approvalGrantIds"],
    "authority.approvalGrantIds",
  );
  if (
    typeof authority["mergePolicy"] !== "string" ||
    !VALID_MERGE_POLICIES.has(authority["mergePolicy"])
  ) {
    throw new WorkPackageValidationError(
      'authority.mergePolicy must be "owner_approval_required" or "scoped_grant".',
    );
  }

  // 5. execution
  const execution = value["execution"];
  if (!isPlainRecord(execution)) {
    throw new WorkPackageValidationError(
      "WorkPackageV1.execution must be an object.",
    );
  }
  assertBoundedInteger(
    execution["maxLocalRepairAttempts"],
    0,
    MAX_LOCAL_REPAIR_ATTEMPTS_HARD_LIMIT,
    "execution.maxLocalRepairAttempts",
  );
  if (typeof execution["allowCloudEscalation"] !== "boolean") {
    throw new WorkPackageValidationError(
      "execution.allowCloudEscalation must be a boolean.",
    );
  }
  assertBoundedInteger(
    execution["maxCloudEscalations"],
    0,
    MAX_CLOUD_ESCALATIONS_HARD_LIMIT,
    "execution.maxCloudEscalations",
  );
  assertNonNegativeFiniteNumber(
    execution["maxSpendUsd"],
    "execution.maxSpendUsd",
  );
  assertNonNegativeFiniteNumber(
    execution["reservedSpendUsd"],
    "execution.reservedSpendUsd",
  );
  assertNonNegativeFiniteNumber(execution["spentUsd"], "execution.spentUsd");
  if (
    typeof execution["maxWallClockMs"] !== "number" ||
    !Number.isFinite(execution["maxWallClockMs"]) ||
    execution["maxWallClockMs"] < 0
  ) {
    throw new WorkPackageValidationError(
      "execution.maxWallClockMs must be a non-negative finite number.",
    );
  }
  if (
    execution["runUntilComplete"] !== undefined &&
    typeof execution["runUntilComplete"] !== "boolean"
  ) {
    throw new WorkPackageValidationError(
      "execution.runUntilComplete must be a boolean.",
    );
  }
  assertOptionalRouteRef(
    execution["architectRoute"],
    "execution.architectRoute",
  );
  assertOptionalRouteRef(
    execution["localWorkerRoute"],
    "execution.localWorkerRoute",
  );
  assertOptionalRouteRef(
    execution["cloudEscalationRoute"],
    "execution.cloudEscalationRoute",
  );
  assertOptionalRouteRef(
    execution["localFallbackRoute"],
    "execution.localFallbackRoute",
  );

  // 6. verification
  const verification = value["verification"];
  if (!isPlainRecord(verification)) {
    throw new WorkPackageValidationError(
      "WorkPackageV1.verification must be an object.",
    );
  }
  assertStringArray(verification["commands"], "verification.commands");
  if (typeof verification["requireDiff"] !== "boolean") {
    throw new WorkPackageValidationError(
      "verification.requireDiff must be a boolean.",
    );
  }
  assertNonEmptyString(
    verification["trustedVerifierId"],
    "verification.trustedVerifierId",
  );
  if (!Array.isArray(verification["checks"])) {
    throw new WorkPackageValidationError(
      "verification.checks must be an array.",
    );
  }
  for (const [index, check] of verification["checks"].entries()) {
    assertVerificationCheck(check, `verification.checks[${index}]`);
  }

  // 7. handoff
  const handoff = value["handoff"];
  if (!isPlainRecord(handoff)) {
    throw new WorkPackageValidationError(
      "WorkPackageV1.handoff must be an object.",
    );
  }
  if (
    typeof handoff["status"] !== "string" ||
    !VALID_HANDOFF_STATUSES.has(handoff["status"])
  ) {
    throw new WorkPackageValidationError(
      "handoff.status is not a valid WorkPackageV1 handoff status.",
    );
  }
  if (
    typeof handoff["currentStage"] !== "string" ||
    !VALID_STAGES.has(handoff["currentStage"])
  ) {
    throw new WorkPackageValidationError(
      "handoff.currentStage is not a valid orchestrator stage.",
    );
  }
  if (!Array.isArray(handoff["attempts"])) {
    throw new WorkPackageValidationError("handoff.attempts must be an array.");
  }
  for (const [index, attempt] of handoff["attempts"].entries()) {
    assertAttemptRecord(attempt, `handoff.attempts[${index}]`);
  }
  if (
    handoff["finalDiffSummary"] !== undefined &&
    typeof handoff["finalDiffSummary"] !== "string"
  ) {
    throw new WorkPackageValidationError(
      "handoff.finalDiffSummary must be a string.",
    );
  }
  if (
    handoff["verificationSummary"] !== undefined &&
    typeof handoff["verificationSummary"] !== "string"
  ) {
    throw new WorkPackageValidationError(
      "handoff.verificationSummary must be a string.",
    );
  }
  if (
    handoff["escalationReason"] !== undefined &&
    typeof handoff["escalationReason"] !== "string"
  ) {
    throw new WorkPackageValidationError(
      "handoff.escalationReason must be a string.",
    );
  }
  assertOptionalNonEmptyString(
    handoff["mergeCommitSha"],
    "handoff.mergeCommitSha",
  );
  assertIsoTimestamp(handoff["updatedAt"], "handoff.updatedAt");
}

/**
 * Formats a wall-clock timeout in plain English without exposing raw
 * millisecond configuration keys.
 */
export function formatWallClockTimeoutMessage(maxWallClockMs: number): string {
  if (maxWallClockMs >= 60_000) {
    const minutes = Math.max(1, Math.round(maxWallClockMs / 60_000));
    return `Stopped after ${minutes} minute${minutes === 1 ? "" : "s"} (time limit reached). Turn on 'Run until complete' for longer local-model tasks.`;
  }
  const seconds = Math.max(1, Math.round(maxWallClockMs / 1000));
  return `Stopped after ${seconds} second${seconds === 1 ? "" : "s"} (time limit reached). Turn on 'Run until complete' for longer local-model tasks.`;
}

/** Counts initial local worker + local repair attempts on a work package. */
export function countOrchestratorLocalAttempts(
  attempts: readonly OrchestratorAttemptRecordV1[],
): number {
  return attempts.filter(
    (attempt) =>
      attempt.stage === "local_worker" || attempt.stage === "local_repair",
  ).length;
}

/**
 * Counts bounded repair attempts (`localAttempts - 1`, minimum 0) so 1 initial
 * attempt + 2 repairs reports `2`, never `3/2`.
 */
export function countOrchestratorRepairAttempts(
  attempts: readonly OrchestratorAttemptRecordV1[],
): number {
  return Math.max(0, countOrchestratorLocalAttempts(attempts) - 1);
}

export function createWorkPackageV1(
  input: CreateWorkPackageV1Input,
): WorkPackageV1 {
  const createdAt = input.identity.createdAt ?? new Date().toISOString();
  const updatedAt = input.handoff?.updatedAt ?? createdAt;
  const runUntilComplete = input.execution?.runUntilComplete === true;
  const defaultWallClockMs = runUntilComplete
    ? 0
    : isLocalOrchestratorRoute(input.execution?.localWorkerRoute)
      ? DEFAULT_LOCAL_WORKER_MAX_WALL_CLOCK_MS
      : DEFAULT_MAX_WALL_CLOCK_MS;
  const normalizedRequiredFiles = validateRequiredFiles(
    input.intent.requiredFiles,
    {
      readOnly: input.verification?.requireDiff === false,
      workerWritablePaths: input.authority?.workerWritablePaths,
      verifierProtectedPaths: input.authority?.verifierProtectedPaths,
      label: "intent.requiredFiles",
    },
  );
  const pkg: WorkPackageV1 = {
    identity: {
      workPackageId: input.identity.workPackageId ?? `wp-${randomUUID()}`,
      taskId: input.identity.taskId,
      runId: input.identity.runId,
      createdAt,
      schemaVersion: WORK_PACKAGE_V1_SCHEMA_VERSION,
    },
    intent: {
      goal: input.intent.goal,
      ...(input.intent.ownerGoal !== undefined
        ? { ownerGoal: input.intent.ownerGoal }
        : {}),
      summary: input.intent.summary ?? input.intent.goal,
      acceptanceCriteria: [...(input.intent.acceptanceCriteria ?? [])],
      ...(input.intent.nonGoals !== undefined
        ? { nonGoals: [...input.intent.nonGoals] }
        : {}),
      ...(input.intent.targetFiles !== undefined
        ? { targetFiles: [...input.intent.targetFiles] }
        : {}),
      ...(normalizedRequiredFiles !== undefined
        ? { requiredFiles: [...normalizedRequiredFiles] }
        : {}),
    },
    context: {
      ...(input.context.projectId !== undefined
        ? { projectId: input.context.projectId }
        : {}),
      workspaceId: input.context.workspaceId,
      baseBranch: input.context.baseBranch,
      baseHeadSha: input.context.baseHeadSha ?? "",
      worktreeBranch: input.context.worktreeBranch ?? "",
      worktreePath: input.context.worktreePath ?? "",
      classification: input.context.classification ?? "internal",
      relevantFiles: [...(input.context.relevantFiles ?? [])],
    },
    authority: {
      allowedTools: [...(input.authority?.allowedTools ?? [])],
      workerWritablePaths: [...(input.authority?.workerWritablePaths ?? [])],
      verifierProtectedPaths: [
        ...(input.authority?.verifierProtectedPaths ?? []),
      ],
      ...(input.authority?.approvalGrantIds !== undefined
        ? { approvalGrantIds: [...input.authority.approvalGrantIds] }
        : {}),
      mergePolicy: input.authority?.mergePolicy ?? "owner_approval_required",
    },
    execution: {
      maxLocalRepairAttempts:
        input.execution?.maxLocalRepairAttempts ??
        DEFAULT_LOCAL_REPAIR_ATTEMPTS,
      allowCloudEscalation: input.execution?.allowCloudEscalation ?? false,
      maxCloudEscalations:
        input.execution?.maxCloudEscalations ?? DEFAULT_CLOUD_ESCALATIONS,
      maxSpendUsd: input.execution?.maxSpendUsd ?? 1,
      reservedSpendUsd: input.execution?.reservedSpendUsd ?? 0,
      spentUsd: input.execution?.spentUsd ?? 0,
      maxWallClockMs: input.execution?.maxWallClockMs ?? defaultWallClockMs,
      ...(input.execution?.runUntilComplete !== undefined
        ? { runUntilComplete: input.execution.runUntilComplete }
        : {}),
      ...(input.execution?.architectRoute !== undefined
        ? { architectRoute: { ...input.execution.architectRoute } }
        : {}),
      ...(input.execution?.localWorkerRoute !== undefined
        ? { localWorkerRoute: { ...input.execution.localWorkerRoute } }
        : {}),
      ...(input.execution?.cloudEscalationRoute !== undefined
        ? { cloudEscalationRoute: { ...input.execution.cloudEscalationRoute } }
        : {}),
      ...(input.execution?.localFallbackRoute !== undefined
        ? { localFallbackRoute: { ...input.execution.localFallbackRoute } }
        : {}),
    },
    verification: {
      commands: [...(input.verification?.commands ?? [])],
      requireDiff: input.verification?.requireDiff ?? true,
      trustedVerifierId:
        input.verification?.trustedVerifierId ?? DEFAULT_TRUSTED_VERIFIER_ID,
      checks: [...(input.verification?.checks ?? [])],
    },
    handoff: {
      status: input.handoff?.status ?? "draft",
      currentStage: input.handoff?.currentStage ?? "draft",
      attempts: [...(input.handoff?.attempts ?? [])],
      ...(input.handoff?.finalDiffSummary !== undefined
        ? { finalDiffSummary: input.handoff.finalDiffSummary }
        : {}),
      ...(input.handoff?.verificationSummary !== undefined
        ? { verificationSummary: input.handoff.verificationSummary }
        : {}),
      ...(input.handoff?.escalationReason !== undefined
        ? { escalationReason: input.handoff.escalationReason }
        : {}),
      ...(input.handoff?.mergeCommitSha !== undefined
        ? { mergeCommitSha: input.handoff.mergeCommitSha }
        : {}),
      updatedAt,
    },
  };
  assertWorkPackageV1(pkg);
  return pkg;
}
