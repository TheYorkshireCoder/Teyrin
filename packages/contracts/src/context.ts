import type { DataClassification } from "./memory.js";
import type { JsonValue, SourceTrust } from "./model.js";

export const CONTEXT_CONTRACT_VERSION = "2026-08-11" as const;

export interface ContextScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
}

export interface ContextSourcePointer {
  readonly checksum?: string;
  readonly locator: string;
  readonly sourceId: string;
  readonly versionId?: string;
}

export interface ConversationMessage {
  readonly content: string;
  readonly role: "assistant" | "tool" | "user";
  readonly sensitivity: DataClassification;
  readonly sourcePointers: readonly ContextSourcePointer[];
  readonly sourceTrust: SourceTrust;
  /**
   * For a question asked again (Regenerate, Edit) or asked while looking at an
   * earlier version: how many questions back the one it follows is. Left out
   * for an ordinary question, which follows the one before it. It is a count,
   * not an id, because ids differ between a person's devices.
   */
  readonly turnsBack?: number;
}

interface ConversationEventBase {
  readonly contractVersion: typeof CONTEXT_CONTRACT_VERSION;
  readonly conversationId: string;
  readonly eventHash: string;
  readonly id: string;
  readonly occurredAt: string;
  readonly previousHash?: string;
  readonly scope: ContextScope;
  readonly sequence: number;
}

export interface ConversationMessageAdded extends ConversationEventBase {
  readonly message: ConversationMessage;
  readonly type: "conversation.message_added";
}

export interface ConversationMessageDeleted extends ConversationEventBase {
  readonly reason: string;
  readonly targetEventId: string;
  readonly type: "conversation.message_deleted";
}

export interface ConversationMessageCorrected extends ConversationEventBase {
  readonly reason: string;
  readonly replacement: ConversationMessage;
  readonly targetEventId: string;
  readonly type: "conversation.message_corrected";
}

export type ConversationEvent =
  | ConversationMessageAdded
  | ConversationMessageCorrected
  | ConversationMessageDeleted;

export interface ConversationProjectionMessage {
  readonly eventHash: string;
  readonly eventId: string;
  readonly message: ConversationMessage;
  readonly occurredAt: string;
  readonly sequence: number;
}

export interface CheckpointSummary {
  readonly conversationId: string;
  readonly createdAt: string;
  readonly decisions: readonly string[];
  readonly endSequence: number;
  readonly eventHashes: readonly string[];
  readonly eventIds: readonly string[];
  readonly id: string;
  readonly namedEntities: readonly string[];
  readonly sourcePointers: readonly ContextSourcePointer[];
  readonly startSequence: number;
  readonly status: "active" | "invalidated" | "superseded";
  readonly summary: string;
  readonly summariser: {
    readonly model: string;
    readonly version: string;
  };
  readonly supersededBy?: string;
  readonly unresolvedCommitments: readonly string[];
  readonly version: number;
}

export type ContextLayer =
  | "system_policy"
  | "task_state"
  | "memory"
  | "recent_conversation"
  | "checkpoint"
  | "conversation_recall"
  | "source_evidence"
  | "tool_schema";

export interface ContextItem {
  readonly content: string;
  readonly contradictionGroup?: string;
  readonly id: string;
  readonly layer: ContextLayer;
  readonly occurredAt: string;
  readonly permissionStatus?: "active" | "revoked";
  readonly provenanceScore: number;
  readonly relevance: number;
  readonly required: boolean;
  readonly scope: ContextScope;
  readonly sensitivity: DataClassification;
  readonly sourcePointers: readonly ContextSourcePointer[];
}

export interface ContextCompileRequest {
  readonly asOf: string;
  readonly budgetTokens: number;
  readonly contractVersion: typeof CONTEXT_CONTRACT_VERSION;
  readonly items: readonly ContextItem[];
  readonly rawCandidateTokens: number;
  readonly scope: ContextScope;
  readonly taskId: string;
}

export interface ContextCompileMetrics {
  readonly compactionRatio: number;
  readonly omittedItems: number;
  readonly permissionDeniedItems: number;
  readonly rawCandidateTokens: number;
  readonly selectedItems: number;
  readonly sentTokens: number;
  readonly tokensAvoided: number;
}

export interface CompiledContextPackage {
  readonly asOf: string;
  readonly budgetTokens: number;
  readonly contractVersion: typeof CONTEXT_CONTRACT_VERSION;
  readonly items: readonly (ContextItem & {
    readonly estimatedTokens: number;
  })[];
  readonly metrics: ContextCompileMetrics;
  readonly omittedItemIds: readonly string[];
  readonly packageId: string;
  readonly scope: ContextScope;
  readonly taskId: string;
}

export type ApplicationCacheKind =
  | "document_parse"
  | "ocr"
  | "render"
  | "embedding"
  | "reranker"
  | "tool_result"
  | "artifact_intermediate";

export interface ApplicationCacheIdentity {
  readonly contentHash: string;
  readonly kind: ApplicationCacheKind;
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly tenantId: string;
  readonly workspaceId: string;
}

export interface ApplicationCacheEntry extends ApplicationCacheIdentity {
  readonly classification: DataClassification;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly invalidatedAt?: string;
  readonly invalidationReason?:
    "deleted" | "permission_revoked" | "retention" | "source_revision";
  readonly value: JsonValue;
}

export interface ApplicationCacheMetrics {
  readonly denied: number;
  readonly hits: number;
  readonly invalidations: number;
  readonly misses: number;
  readonly writes: number;
}

export interface ProviderPromptCacheCapability {
  readonly retentionModes: readonly ("ephemeral" | "provider_managed")[];
  readonly stickyRouting: boolean;
  readonly supportsIdenticalResponseCache: boolean;
  readonly supported: boolean;
}

export interface ProviderPromptCachePolicy {
  readonly allowIdenticalResponseCache: boolean;
  readonly allowProviderCache: boolean;
  readonly allowedRoutes: readonly string[];
  readonly maxClassification: DataClassification;
  readonly requireEphemeralRetention: boolean;
}

export interface ProviderPromptCacheDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly retentionMode?: "ephemeral" | "provider_managed";
}

export interface ProviderPromptCacheRecord {
  readonly cacheablePrefixHash: string;
  readonly costAvoidedGbp: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly invalidationReason?: string;
  readonly provider: string;
  readonly readTokens: number;
  readonly retentionMode: "ephemeral" | "provider_managed";
  readonly route: string;
  readonly taskId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly writeTokens: number;
}

export interface ContextTelemetryRecord {
  readonly applicationCache: ApplicationCacheMetrics;
  readonly compile: ContextCompileMetrics;
  readonly estimatedCostAvoidedGbp: number;
  readonly estimatedLatencyAvoidedMs: number;
  readonly occurredAt: string;
  readonly promptCacheHit: boolean;
  readonly qualityDelta: number;
  readonly scope: ContextScope;
  readonly taskId: string;
}

export function assertContextCompileRequest(
  value: unknown,
): asserts value is ContextCompileRequest {
  if (!isRecord(value) || value.contractVersion !== CONTEXT_CONTRACT_VERSION) {
    throw new TypeError("Unsupported context-compile contract.");
  }
  assertScope(value.scope);
  assertIdentifier(value.taskId, "taskId");
  if (
    typeof value.budgetTokens !== "number" ||
    !Number.isInteger(value.budgetTokens) ||
    value.budgetTokens < 64 ||
    value.budgetTokens > 1_000_000
  ) {
    throw new TypeError(
      "Context token budget must be between 64 and 1,000,000.",
    );
  }
  if (
    typeof value.rawCandidateTokens !== "number" ||
    !Number.isInteger(value.rawCandidateTokens) ||
    value.rawCandidateTokens < 0
  ) {
    throw new TypeError("Raw candidate tokens must be a non-negative integer.");
  }
  if (!validTimestamp(value.asOf)) {
    throw new TypeError("Context asOf must be an ISO timestamp.");
  }
  if (!Array.isArray(value.items) || value.items.length === 0) {
    throw new TypeError("Context compiler requires candidate items.");
  }
  for (const item of value.items) assertContextItem(item);
}

function assertContextItem(value: unknown): asserts value is ContextItem {
  if (!isRecord(value)) throw new TypeError("Context item must be an object.");
  assertIdentifier(value.id, "item id");
  assertScope(value.scope);
  if (typeof value.content !== "string" || value.content.length === 0) {
    throw new TypeError("Context item content is required.");
  }
  for (const score of [value.relevance, value.provenanceScore]) {
    if (typeof score !== "number" || score < 0 || score > 1) {
      throw new TypeError("Context scores must be between 0 and 1.");
    }
  }
  if (typeof value.required !== "boolean") {
    throw new TypeError("Context item required must be boolean.");
  }
  if (!validTimestamp(value.occurredAt)) {
    throw new TypeError("Context item occurredAt must be an ISO timestamp.");
  }
  if (
    ![
      "system_policy",
      "task_state",
      "memory",
      "recent_conversation",
      "checkpoint",
      "conversation_recall",
      "source_evidence",
      "tool_schema",
    ].includes(String(value.layer))
  ) {
    throw new TypeError("Context item layer is unsupported.");
  }
  if (
    !["public", "internal", "confidential", "restricted"].includes(
      String(value.sensitivity),
    )
  ) {
    throw new TypeError("Context item sensitivity is unsupported.");
  }
  if (
    value.permissionStatus !== undefined &&
    value.permissionStatus !== "active" &&
    value.permissionStatus !== "revoked"
  ) {
    throw new TypeError("Context item permission status is unsupported.");
  }
  if (!Array.isArray(value.sourcePointers)) {
    throw new TypeError("Context item source pointers must be an array.");
  }
  for (const pointer of value.sourcePointers) {
    if (!isRecord(pointer))
      throw new TypeError("Context source pointer is invalid.");
    assertIdentifier(pointer.sourceId, "sourceId");
    if (typeof pointer.locator !== "string" || !pointer.locator.trim()) {
      throw new TypeError("Context source locator is required.");
    }
  }
}

function assertScope(value: unknown): asserts value is ContextScope {
  if (!isRecord(value)) throw new TypeError("Context scope is required.");
  for (const key of ["tenantId", "userId", "workspaceId"] as const) {
    assertIdentifier(value[key], key);
  }
}

function assertIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    throw new TypeError(`Context ${label} must be a safe identifier.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) &&
    Number.isFinite(Date.parse(value))
  );
}
