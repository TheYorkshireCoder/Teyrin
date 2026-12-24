import type { DataClassification } from "./memory.js";
import {
  assertExplicitModelIdV1,
  assertModelRouteChoiceV1,
} from "./desktop-chat-v2.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const CHAT_RUN_V1_CONTRACT_VERSION = "2026-09-12" as const;
export const CHAT_RUN_MAX_ATTEMPTS_V1 = 4;
export const CHAT_RUN_MAX_PARTIAL_TEXT_BYTES_V1 = 65_536;

export type ChatRunStatusV1 =
  | "abandoned"
  | "active"
  | "completed"
  | "reconciliation_required"
  | "retryable";
export type ChatRunAttemptStatusV1 =
  | "cancel_requested"
  | "cancelled"
  | "completed"
  | "failed"
  | "interrupted"
  | "prepared"
  | "reconciliation_required"
  | "running";
export type ChatRunLeaseStatusV1 =
  "active" | "not_started" | "reconciliation_required" | "settled";

export interface ChatRunSourceLocatorV1 {
  readonly checksum: string;
  readonly displayLocator: string;
  readonly kind: "connector" | "local_file" | "public_web" | "workspace";
  readonly sourceId: string;
  readonly versionId: string;
}
export interface ChatRunArtifactLocatorV1 {
  readonly artifactId: string;
  readonly contentHash: string;
  readonly taskId: string;
  readonly versionId: string;
}
export interface ChatRunAttemptV1 {
  readonly artifactLocators: readonly ChatRunArtifactLocatorV1[];
  readonly attemptId: string;
  readonly checkpointSequence: number;
  readonly completedAt?: string;
  readonly createdAt: string;
  readonly eventDigest?: string;
  readonly leaseStatus: ChatRunLeaseStatusV1;
  readonly partialText: string;
  readonly partialTextTruncated: boolean;
  readonly previousEventDigest?: string;
  readonly requestId: string;
  readonly safeErrorCode?: string;
  readonly sourceLocators: readonly ChatRunSourceLocatorV1[];
  readonly status: ChatRunAttemptStatusV1;
  readonly streamId: string;
  readonly taskId: string;
  readonly updatedAt: string;
}
export interface ChatRunRequestSnapshotV1 {
  readonly inputClassification: DataClassification;
  readonly intent?: "auto" | "chat" | "research" | "work";
  readonly modelId?: string;
  readonly modelRoute: string;
  readonly promptDigest: string;
  readonly researchProviderId?:
    | "auto"
    | "duckduckgo"
    | "firecrawl"
    | "openrouter"
    | "perplexity"
    | "tavily";
}
export interface ChatRunRecordV1 {
  readonly attempts: readonly ChatRunAttemptV1[];
  readonly contractVersion: typeof CHAT_RUN_V1_CONTRACT_VERSION;
  readonly conversationId: string;
  readonly createdAt: string;
  readonly memoryConsideredAt?: string;
  readonly previousRecordHash?: string;
  readonly recordHash: string;
  readonly request: ChatRunRequestSnapshotV1;
  readonly revision: number;
  readonly runId: string;
  readonly scope: CanonicalScopeV2;
  readonly status: ChatRunStatusV1;
  readonly updatedAt: string;
  readonly userEventDigest: string;
  readonly userEventId: string;
}

export function assertChatRunRecordV1(
  value: unknown,
): asserts value is ChatRunRecordV1 {
  if (!isRecord(value)) throw new TypeError("Chat run record is required.");
  assertExactKeys(
    value,
    [
      "attempts",
      "contractVersion",
      "conversationId",
      "createdAt",
      "memoryConsideredAt",
      "previousRecordHash",
      "recordHash",
      "request",
      "revision",
      "runId",
      "scope",
      "status",
      "updatedAt",
      "userEventDigest",
      "userEventId",
    ],
    "Chat run record",
  );
  if (value.contractVersion !== CHAT_RUN_V1_CONTRACT_VERSION)
    throw new TypeError("Unsupported chat run contract.");
  assertCanonicalScopeV2(value.scope, "Chat run scope");
  for (const key of ["conversationId", "runId", "userEventId"] as const)
    assertIdentifier(value[key], `Chat run ${key}`);
  assertSha256(value.userEventDigest, "Chat run userEventDigest");
  assertSha256(value.recordHash, "Chat run recordHash");
  if (value.previousRecordHash !== undefined)
    assertSha256(value.previousRecordHash, "Chat run previousRecordHash");
  assertTimestamp(value.createdAt, "Chat run createdAt");
  assertTimestamp(value.updatedAt, "Chat run updatedAt");
  if (value.memoryConsideredAt !== undefined)
    assertTimestamp(value.memoryConsideredAt, "Chat run memoryConsideredAt");
  assertPositiveInteger(value.revision, "Chat run revision");
  assertChatRunRequestSnapshotV1(value.request);
  assertChatRunStatusV1(value.status);
  if (
    !Array.isArray(value.attempts) ||
    value.attempts.length < 1 ||
    value.attempts.length > CHAT_RUN_MAX_ATTEMPTS_V1
  )
    throw new TypeError("Chat run attempt count is outside policy.");
  value.attempts.forEach(assertChatRunAttemptV1);
  const checked = value as unknown as ChatRunRecordV1;
  assertUniqueAttemptIdentities(checked.attempts);
  assertRunDispositionMatchesLatestAttempt(checked);
  if (checked.revision === 1 && checked.previousRecordHash !== undefined)
    throw new TypeError("Initial chat run revision cannot have a predecessor.");
  if (checked.revision > 1 && checked.previousRecordHash === undefined)
    throw new TypeError("Later chat run revisions require a predecessor hash.");
  if (Date.parse(checked.updatedAt) < Date.parse(checked.createdAt))
    throw new TypeError("Chat run updatedAt cannot precede createdAt.");
}

export function assertChatRunAttemptV1(
  value: unknown,
): asserts value is ChatRunAttemptV1 {
  if (!isRecord(value)) throw new TypeError("Chat run attempt is required.");
  assertExactKeys(
    value,
    [
      "artifactLocators",
      "attemptId",
      "checkpointSequence",
      "completedAt",
      "createdAt",
      "eventDigest",
      "leaseStatus",
      "partialText",
      "partialTextTruncated",
      "previousEventDigest",
      "requestId",
      "safeErrorCode",
      "sourceLocators",
      "status",
      "streamId",
      "taskId",
      "updatedAt",
    ],
    "Chat run attempt",
  );
  for (const key of ["attemptId", "requestId", "streamId", "taskId"] as const)
    assertIdentifier(value[key], `Chat run attempt ${key}`);
  assertTimestamp(value.createdAt, "Chat run attempt createdAt");
  assertTimestamp(value.updatedAt, "Chat run attempt updatedAt");
  if (value.completedAt !== undefined)
    assertTimestamp(value.completedAt, "Chat run attempt completedAt");
  if (
    typeof value.checkpointSequence !== "number" ||
    !Number.isSafeInteger(value.checkpointSequence) ||
    value.checkpointSequence < 0
  )
    throw new TypeError("Chat run checkpointSequence is invalid.");
  if (value.eventDigest !== undefined)
    assertSha256(value.eventDigest, "Chat run attempt eventDigest");
  if (value.previousEventDigest !== undefined)
    assertSha256(
      value.previousEventDigest,
      "Chat run attempt previousEventDigest",
    );
  if (value.checkpointSequence === 0 && value.eventDigest !== undefined)
    throw new TypeError(
      "Uncheckpointed chat run attempt cannot have a digest.",
    );
  if (value.checkpointSequence > 0 && value.eventDigest === undefined)
    throw new TypeError("Checkpointed chat run attempt requires a digest.");
  if (
    typeof value.partialText !== "string" ||
    Buffer.byteLength(value.partialText, "utf8") >
      CHAT_RUN_MAX_PARTIAL_TEXT_BYTES_V1 ||
    typeof value.partialTextTruncated !== "boolean"
  )
    throw new TypeError("Chat run partial output is invalid.");
  assertChatRunAttemptStatusV1(value.status);
  assertChatRunLeaseStatusV1(value.leaseStatus);
  if (value.safeErrorCode !== undefined)
    assertIdentifier(value.safeErrorCode, "Chat run attempt safeErrorCode");
  if (!Array.isArray(value.sourceLocators) || value.sourceLocators.length > 64)
    throw new TypeError("Chat run source locators exceed policy.");
  value.sourceLocators.forEach(assertChatRunSourceLocatorV1);
  if (
    !Array.isArray(value.artifactLocators) ||
    value.artifactLocators.length > 16
  )
    throw new TypeError("Chat run artifact locators exceed policy.");
  value.artifactLocators.forEach(assertChatRunArtifactLocatorV1);
  if (
    (value.artifactLocators as readonly ChatRunArtifactLocatorV1[]).some(
      (locator) => locator.taskId !== value.taskId,
    )
  )
    throw new TypeError("Chat run artifact task ownership is invalid.");
  assertAttemptStateConsistency(value as unknown as ChatRunAttemptV1);
}

function assertChatRunRequestSnapshotV1(
  value: unknown,
): asserts value is ChatRunRequestSnapshotV1 {
  if (!isRecord(value)) throw new TypeError("Chat run request is required.");
  assertExactKeys(
    value,
    [
      "inputClassification",
      "intent",
      "modelId",
      "modelRoute",
      "promptDigest",
      "researchProviderId",
    ],
    "Chat run request",
  );
  if (
    value.inputClassification !== "public" &&
    value.inputClassification !== "internal" &&
    value.inputClassification !== "confidential" &&
    value.inputClassification !== "restricted"
  )
    throw new TypeError("Chat run input classification is invalid.");
  assertModelRouteChoiceV1(value.modelRoute, "Chat run modelRoute");
  assertSha256(value.promptDigest, "Chat run promptDigest");
  if (
    value.intent !== undefined &&
    value.intent !== "auto" &&
    value.intent !== "chat" &&
    value.intent !== "research" &&
    value.intent !== "work"
  )
    throw new TypeError("Chat run intent is invalid.");
  if (value.modelId !== undefined) {
    assertExplicitModelIdV1(value.modelId, "Chat run modelId");
  }
  if (
    value.researchProviderId !== undefined &&
    value.researchProviderId !== "auto" &&
    value.researchProviderId !== "duckduckgo" &&
    value.researchProviderId !== "firecrawl" &&
    value.researchProviderId !== "openrouter" &&
    value.researchProviderId !== "perplexity" &&
    value.researchProviderId !== "tavily"
  )
    throw new TypeError("Chat run research provider is invalid.");
}
export function assertChatRunSourceLocatorV1(value: unknown): void {
  if (!isRecord(value))
    throw new TypeError("Chat run source locator is invalid.");
  assertExactKeys(
    value,
    ["checksum", "displayLocator", "kind", "sourceId", "versionId"],
    "Chat run source locator",
  );
  assertSha256(value.checksum, "Chat run source checksum");
  assertNonEmptyString(value.displayLocator, "Chat run source displayLocator");
  if (value.displayLocator.length > 2_048)
    throw new TypeError("Chat run source displayLocator is too long.");
  if (
    value.kind !== "connector" &&
    value.kind !== "local_file" &&
    value.kind !== "public_web" &&
    value.kind !== "workspace"
  )
    throw new TypeError("Chat run source kind is invalid.");
  assertIdentifier(value.sourceId, "Chat run source sourceId");
  assertIdentifier(value.versionId, "Chat run source versionId");
}
export function assertChatRunArtifactLocatorV1(
  value: unknown,
): asserts value is ChatRunArtifactLocatorV1 {
  if (!isRecord(value))
    throw new TypeError("Chat run artifact locator is invalid.");
  assertExactKeys(
    value,
    ["artifactId", "contentHash", "taskId", "versionId"],
    "Chat run artifact locator",
  );
  assertIdentifier(value.artifactId, "Chat run artifact artifactId");
  assertSha256(value.contentHash, "Chat run artifact contentHash");
  assertIdentifier(value.taskId, "Chat run artifact taskId");
  assertIdentifier(value.versionId, "Chat run artifact versionId");
}
function assertAttemptStateConsistency(attempt: ChatRunAttemptV1): void {
  const terminal = [
    "cancelled",
    "completed",
    "failed",
    "interrupted",
    "reconciliation_required",
  ].includes(attempt.status);
  if (terminal !== (attempt.completedAt !== undefined))
    throw new TypeError("Chat run terminal timestamp is inconsistent.");
  if (
    terminal &&
    attempt.status !== "reconciliation_required" &&
    attempt.leaseStatus !== "settled"
  )
    throw new TypeError("Terminal chat run attempt must have a settled lease.");
  if (
    attempt.status === "reconciliation_required" &&
    attempt.leaseStatus !== "reconciliation_required" &&
    attempt.leaseStatus !== "settled"
  )
    throw new TypeError("Reconciliation attempt must retain its lease state.");
  if (attempt.status === "prepared" && attempt.leaseStatus !== "not_started")
    throw new TypeError(
      "Prepared chat run attempt cannot hold an active lease.",
    );
  if (
    (attempt.status === "running" || attempt.status === "cancel_requested") &&
    attempt.leaseStatus !== "active"
  )
    throw new TypeError("Active chat run attempt requires an active lease.");
  if (Date.parse(attempt.updatedAt) < Date.parse(attempt.createdAt))
    throw new TypeError("Chat run attempt updatedAt cannot precede createdAt.");
}
function assertUniqueAttemptIdentities(
  attempts: readonly ChatRunAttemptV1[],
): void {
  for (const key of ["attemptId", "requestId", "streamId", "taskId"] as const)
    if (
      new Set(attempts.map((attempt) => attempt[key])).size !== attempts.length
    )
      throw new TypeError(`Chat run ${key} values must be unique.`);
}
function assertRunDispositionMatchesLatestAttempt(run: ChatRunRecordV1): void {
  const latest = run.attempts.at(-1);
  if (!latest) throw new TypeError("Chat run requires an attempt.");
  const allowed: Record<ChatRunStatusV1, readonly ChatRunAttemptStatusV1[]> = {
    abandoned: ["cancelled", "failed", "interrupted"],
    active: ["cancel_requested", "prepared", "running"],
    completed: ["completed"],
    reconciliation_required: ["reconciliation_required"],
    retryable: [
      "cancelled",
      "failed",
      "interrupted",
      "reconciliation_required",
    ],
  };
  if (!allowed[run.status].includes(latest.status))
    throw new TypeError(
      "Chat run disposition does not match its latest attempt.",
    );
  if (run.status === "retryable" && latest.leaseStatus !== "settled")
    throw new TypeError(
      "Retryable chat run must have a settled latest attempt.",
    );
}
function assertChatRunStatusV1(
  value: unknown,
): asserts value is ChatRunStatusV1 {
  if (
    value !== "abandoned" &&
    value !== "active" &&
    value !== "completed" &&
    value !== "reconciliation_required" &&
    value !== "retryable"
  )
    throw new TypeError("Chat run status is invalid.");
}
function assertChatRunAttemptStatusV1(
  value: unknown,
): asserts value is ChatRunAttemptStatusV1 {
  if (
    value !== "cancel_requested" &&
    value !== "cancelled" &&
    value !== "completed" &&
    value !== "failed" &&
    value !== "interrupted" &&
    value !== "prepared" &&
    value !== "reconciliation_required" &&
    value !== "running"
  )
    throw new TypeError("Chat run attempt status is invalid.");
}
function assertChatRunLeaseStatusV1(
  value: unknown,
): asserts value is ChatRunLeaseStatusV1 {
  if (
    value !== "active" &&
    value !== "not_started" &&
    value !== "reconciliation_required" &&
    value !== "settled"
  )
    throw new TypeError("Chat run lease status is invalid.");
}
