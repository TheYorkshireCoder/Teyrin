import type { JsonValue } from "./model.js";

export const MEMORY_CONTRACT_VERSION = "2026-08-11" as const;
export const MEMORY_POLICY_VERSION = "memory-policy/2026-08-11" as const;

const MEMORY_SCOPE_TYPES = [
  "private_session",
  "user_private",
  "workspace_private",
  "workspace_shared",
  "team",
  "organisation",
  "system",
] as const;
const MEMORY_CATEGORIES = [
  "preference",
  "fact",
  "relationship",
  "decision",
  "procedure",
  "open_item",
] as const;
const DATA_CLASSIFICATIONS = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;
const MEMORY_CREATORS = ["user", "assistant", "connector", "admin"] as const;
const EVIDENCE_TRUST_LEVELS = [
  "explicit_user",
  "admin_approved",
  "authoritative_system",
  "user_confirmed",
  "approved_task",
  "trusted_document",
  "message",
  "assistant_inference",
  "untrusted_content",
] as const;
const EVIDENCE_SOURCE_TYPES = [
  "user_statement",
  "admin_policy",
  "system_record",
  "task_outcome",
  "document",
  "message",
  "assistant_inference",
] as const;

export type MemoryScopeType =
  | "private_session"
  | "user_private"
  | "workspace_private"
  | "workspace_shared"
  | "team"
  | "organisation"
  | "system";

export type MemoryCategory =
  | "preference"
  | "fact"
  | "relationship"
  | "decision"
  | "procedure"
  | "open_item";

export type MemoryStatus =
  "candidate" | "active" | "superseded" | "disputed" | "expired" | "deleted";

export type DataClassification =
  "public" | "internal" | "confidential" | "restricted";

/** Canonical monotonic security ordering. Never infer this from array position. */
export const DATA_CLASSIFICATION_RANK: Readonly<
  Record<DataClassification, number>
> = Object.freeze({
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
});

export function effectiveDataClassification(
  classifications: readonly DataClassification[],
): DataClassification {
  if (classifications.length === 0) {
    throw new TypeError("At least one data classification is required.");
  }
  return classifications.reduce((highest, candidate) =>
    DATA_CLASSIFICATION_RANK[candidate] > DATA_CLASSIFICATION_RANK[highest]
      ? candidate
      : highest,
  );
}

export function classificationAtMost(
  classification: DataClassification,
  maximum: DataClassification,
): boolean {
  return (
    DATA_CLASSIFICATION_RANK[classification] <=
    DATA_CLASSIFICATION_RANK[maximum]
  );
}

export type MemoryCreator = "user" | "assistant" | "connector" | "admin";

export type EvidenceTrust =
  | "explicit_user"
  | "admin_approved"
  | "authoritative_system"
  | "user_confirmed"
  | "approved_task"
  | "trusted_document"
  | "message"
  | "assistant_inference"
  | "untrusted_content";

export interface MemoryAccessContext {
  readonly isAdmin?: boolean;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly teamIds: readonly string[];
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId?: string;
}

export interface MemoryScope {
  readonly ownerUserId?: string;
  readonly scopeId: string;
  readonly type: MemoryScopeType;
}

export interface MemoryEntityRef {
  readonly id: string;
  readonly label?: string;
  readonly type: string;
}

export interface MemoryEvidenceRef {
  readonly evidenceId: string;
  readonly observedAt: string;
  readonly permissionStatus?: "active" | "revoked";
  readonly sourceConversationId?: string;
  readonly sourceConversationTitle?: string;
  readonly sourceId?: string;
  readonly sourceType:
    | "user_statement"
    | "admin_policy"
    | "system_record"
    | "task_outcome"
    | "document"
    | "message"
    | "assistant_inference";
  readonly trust: EvidenceTrust;
}

export interface MemoryCandidateInput {
  readonly category: MemoryCategory;
  readonly confidence: number;
  readonly createdBy: MemoryCreator;
  readonly expiresAt?: string;
  readonly naturalLanguage: string;
  readonly object: JsonValue;
  readonly observedAt: string;
  readonly pinned?: boolean;
  readonly predicate: string;
  readonly projectId?: string;
  readonly provenance: readonly MemoryEvidenceRef[];
  readonly scope: MemoryScope;
  readonly sensitivity: DataClassification;
  readonly sourceConversationId?: string;
  readonly sourceConversationTitle?: string;
  readonly subject?: MemoryEntityRef;
  readonly validFrom?: string;
  readonly validTo?: string;
}

export interface MemoryRecord extends MemoryCandidateInput {
  readonly accessCount?: number;
  readonly confirmedByUser: boolean;
  readonly createdAt: string;
  readonly id: string;
  readonly lastAccessedAt?: string;
  readonly policyVersion: typeof MEMORY_POLICY_VERSION;
  readonly status: MemoryStatus;
  readonly supersededBy?: string;
  readonly supersedes: readonly string[];
  readonly tenantId: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface MemoryWriteRequest {
  readonly access: MemoryAccessContext;
  readonly candidate: MemoryCandidateInput;
  readonly contractVersion: typeof MEMORY_CONTRACT_VERSION;
  readonly mode: "automatic_candidate" | "explicit_remember";
}

export interface MemoryConfirmationRequest {
  readonly access: MemoryAccessContext;
  readonly contractVersion: typeof MEMORY_CONTRACT_VERSION;
  readonly recordId: string;
}

export interface MemoryForgetRequest extends MemoryConfirmationRequest {
  readonly reason?: string;
}

export interface MemoryQuery {
  readonly access: MemoryAccessContext;
  readonly allowCrossProjectProjectFacts?: boolean;
  readonly asOf: string;
  readonly contractVersion: typeof MEMORY_CONTRACT_VERSION;
  readonly limit: number;
  readonly maxSensitivity: DataClassification;
  readonly purpose: "assistant_context" | "memory_screen" | "why_used";
  readonly query: string;
}

export interface MemoryRetrievalResult {
  readonly lexicalScore: number;
  readonly record: MemoryRecord;
  readonly score: number;
  readonly vectorScore: number;
  readonly whyUsed: string;
}

export interface MemoryContextPackage {
  readonly conflicts: readonly MemoryRetrievalResult[];
  readonly contractVersion: typeof MEMORY_CONTRACT_VERSION;
  readonly currentFacts: readonly MemoryRetrievalResult[];
  readonly decisions: readonly MemoryRetrievalResult[];
  readonly generatedAt: string;
  readonly openItems: readonly MemoryRetrievalResult[];
  readonly packageId: string;
  readonly preferences: readonly MemoryRetrievalResult[];
  readonly procedures: readonly MemoryRetrievalResult[];
  readonly query: string;
  readonly scopeSummary: readonly string[];
}

export interface MemoryQualitySummary {
  readonly active: number;
  readonly averageConfidence: number;
  readonly candidates: number;
  readonly conflicts: number;
  readonly deletedOrExpired: number;
  readonly eventChainValid: boolean;
}

export type MemoryEventType =
  | "memory.candidate_created"
  | "memory.committed"
  | "memory.confirmed"
  | "memory.updated"
  | "memory.pinned"
  | "memory.superseded"
  | "memory.restored"
  | "memory.disputed"
  | "memory.expired"
  | "memory.deleted"
  | "memory.rejected";

export interface MemoryEvent {
  readonly actor: MemoryCreator;
  readonly afterStatus?: MemoryStatus;
  readonly beforeStatus?: MemoryStatus;
  readonly contentHash: string;
  readonly contractVersion: typeof MEMORY_CONTRACT_VERSION;
  readonly eventHash: string;
  readonly id: string;
  readonly occurredAt: string;
  readonly policyVersion: typeof MEMORY_POLICY_VERSION;
  readonly previousHash?: string;
  readonly reason: string;
  readonly recordId: string;
  readonly sequence: number;
  readonly tenantId: string;
  readonly type: MemoryEventType;
}

export type MemoryReconciliationAction =
  "ADD" | "NOOP" | "SUPERSEDE" | "UPDATE";

export interface MemoryWriteResult {
  readonly decision: "candidate" | "committed" | "disputed" | "rejected";
  readonly reason: string;
  readonly reconciliationAction?: MemoryReconciliationAction;
  readonly record?: MemoryRecord;
  readonly requiresConfirmation: boolean;
  readonly supersededIds?: readonly string[];
}

export interface MemoryObservation {
  readonly access: MemoryAccessContext;
  readonly evidence: MemoryEvidenceRef;
  readonly naturalLanguage: string;
  readonly requestedScope: MemoryScope;
  readonly sensitivity: DataClassification;
}

export function assertMemoryWriteRequest(
  value: unknown,
): asserts value is MemoryWriteRequest {
  if (!isRecord(value) || value.contractVersion !== MEMORY_CONTRACT_VERSION) {
    throw new TypeError("Unsupported memory-write contract.");
  }
  assertMemoryAccessContext(value.access);
  if (!isRecord(value.candidate)) {
    throw new TypeError("Memory candidate is required.");
  }
  const candidate = value.candidate;
  if (!includes(MEMORY_CATEGORIES, candidate.category)) {
    throw new TypeError("Memory category is unsupported.");
  }
  if (!includes(MEMORY_CREATORS, candidate.createdBy)) {
    throw new TypeError("Memory creator is unsupported.");
  }
  if (!includes(DATA_CLASSIFICATIONS, candidate.sensitivity)) {
    throw new TypeError("Memory sensitivity is unsupported.");
  }
  if (
    value.mode !== "automatic_candidate" &&
    value.mode !== "explicit_remember"
  ) {
    throw new TypeError("Memory write mode is unsupported.");
  }
  if (
    typeof candidate.naturalLanguage !== "string" ||
    candidate.naturalLanguage.trim().length === 0 ||
    candidate.naturalLanguage.length > 4_000
  ) {
    throw new TypeError(
      "Memory text must contain between 1 and 4,000 characters.",
    );
  }
  if (
    typeof candidate.predicate !== "string" ||
    !/^[a-z][a-z0-9_.-]{0,127}$/.test(candidate.predicate)
  ) {
    throw new TypeError(
      "Memory predicate must be a safe canonical identifier.",
    );
  }
  if (
    typeof candidate.confidence !== "number" ||
    candidate.confidence < 0 ||
    candidate.confidence > 1
  ) {
    throw new TypeError("Memory confidence must be between 0 and 1.");
  }
  assertScope(candidate.scope);
  assertJsonValue(candidate.object, "Memory object");
  if (candidate.subject !== undefined) assertSubject(candidate.subject);
  if (candidate.pinned !== undefined && typeof candidate.pinned !== "boolean") {
    throw new TypeError("Memory pinned flag must be a boolean.");
  }
  if (candidate.projectId !== undefined) {
    assertIdentifier(candidate.projectId, "projectId");
  }
  if (candidate.sourceConversationId !== undefined) {
    assertIdentifier(candidate.sourceConversationId, "sourceConversationId");
  }
  if (
    candidate.sourceConversationTitle !== undefined &&
    (typeof candidate.sourceConversationTitle !== "string" ||
      candidate.sourceConversationTitle.trim().length === 0 ||
      candidate.sourceConversationTitle.length > 240)
  ) {
    throw new TypeError(
      "Memory sourceConversationTitle must be between 1 and 240 characters.",
    );
  }
  if (
    !Array.isArray(candidate.provenance) ||
    candidate.provenance.length === 0
  ) {
    throw new TypeError("Memory provenance is required.");
  }
  for (const evidence of candidate.provenance) assertEvidence(evidence);
  for (const dateField of [
    "observedAt",
    "validFrom",
    "validTo",
    "expiresAt",
  ] as const) {
    const date = candidate[dateField];
    if (date !== undefined && (typeof date !== "string" || !validDate(date))) {
      throw new TypeError(`Memory ${dateField} must be an ISO timestamp.`);
    }
  }
}

export function assertMemoryQuery(
  value: unknown,
): asserts value is MemoryQuery {
  if (!isRecord(value) || value.contractVersion !== MEMORY_CONTRACT_VERSION) {
    throw new TypeError("Unsupported memory-query contract.");
  }
  assertMemoryAccessContext(value.access);
  if (typeof value.query !== "string" || value.query.trim().length === 0) {
    throw new TypeError("Memory query must be non-empty.");
  }
  if (
    typeof value.limit !== "number" ||
    !Number.isInteger(value.limit) ||
    value.limit < 1 ||
    value.limit > 50
  ) {
    throw new TypeError("Memory query limit must be between 1 and 50.");
  }
  if (typeof value.asOf !== "string" || !validDate(value.asOf)) {
    throw new TypeError("Memory query asOf must be an ISO timestamp.");
  }
  if (!includes(DATA_CLASSIFICATIONS, value.maxSensitivity)) {
    throw new TypeError("Memory query sensitivity is unsupported.");
  }
  if (
    value.allowCrossProjectProjectFacts !== undefined &&
    typeof value.allowCrossProjectProjectFacts !== "boolean"
  ) {
    throw new TypeError(
      "Memory query allowCrossProjectProjectFacts must be a boolean.",
    );
  }
  if (
    value.purpose !== "assistant_context" &&
    value.purpose !== "memory_screen" &&
    value.purpose !== "why_used"
  ) {
    throw new TypeError("Memory query purpose is unsupported.");
  }
}

export function assertMemoryAccessContext(
  value: unknown,
): asserts value is MemoryAccessContext {
  if (!isRecord(value))
    throw new TypeError("Memory access context is required.");
  assertIdentifier(value.tenantId, "tenantId");
  assertIdentifier(value.userId, "userId");
  if (!Array.isArray(value.teamIds)) {
    throw new TypeError("Memory access teamIds are required.");
  }
  for (const teamId of value.teamIds) assertIdentifier(teamId, "teamId");
  for (const key of ["workspaceId", "sessionId", "projectId"] as const) {
    if (value[key] !== undefined) assertIdentifier(value[key], key);
  }
  if (value.isAdmin !== undefined && typeof value.isAdmin !== "boolean") {
    throw new TypeError("Memory access isAdmin must be a boolean.");
  }
}

function assertScope(value: unknown): asserts value is MemoryScope {
  if (!isRecord(value)) throw new TypeError("Memory scope is required.");
  assertIdentifier(value.scopeId, "scopeId");
  if (!includes(MEMORY_SCOPE_TYPES, value.type)) {
    throw new TypeError("Memory scope type is unsupported.");
  }
  if (value.ownerUserId !== undefined) {
    assertIdentifier(value.ownerUserId, "ownerUserId");
  }
  const privateScope = [
    "private_session",
    "user_private",
    "workspace_private",
  ].includes(value.type);
  if (privateScope !== (typeof value.ownerUserId === "string")) {
    throw new TypeError(
      "Private memory scopes require one owner; shared scopes cannot have one.",
    );
  }
}

function assertEvidence(value: unknown): asserts value is MemoryEvidenceRef {
  if (!isRecord(value))
    throw new TypeError("Memory evidence must be an object.");
  assertIdentifier(value.evidenceId, "evidenceId");
  if (typeof value.observedAt !== "string" || !validDate(value.observedAt)) {
    throw new TypeError("Memory evidence observedAt must be an ISO timestamp.");
  }
  if (!includes(EVIDENCE_SOURCE_TYPES, value.sourceType)) {
    throw new TypeError("Memory evidence source type is unsupported.");
  }
  if (!includes(EVIDENCE_TRUST_LEVELS, value.trust)) {
    throw new TypeError("Memory evidence trust is unsupported.");
  }
  if (
    value.permissionStatus !== undefined &&
    value.permissionStatus !== "active" &&
    value.permissionStatus !== "revoked"
  ) {
    throw new TypeError("Memory evidence permission status is unsupported.");
  }
  if (value.sourceId !== undefined)
    assertIdentifier(value.sourceId, "sourceId");
  if (value.sourceConversationId !== undefined) {
    assertIdentifier(value.sourceConversationId, "sourceConversationId");
  }
  if (
    value.sourceConversationTitle !== undefined &&
    (typeof value.sourceConversationTitle !== "string" ||
      value.sourceConversationTitle.trim().length === 0 ||
      value.sourceConversationTitle.length > 240)
  ) {
    throw new TypeError(
      "Memory evidence sourceConversationTitle must be between 1 and 240 characters.",
    );
  }
}

function assertSubject(value: unknown): asserts value is MemoryEntityRef {
  if (!isRecord(value))
    throw new TypeError("Memory subject must be an object.");
  assertIdentifier(value.id, "subject id");
  assertIdentifier(value.type, "subject type");
  if (value.label !== undefined && typeof value.label !== "string") {
    throw new TypeError("Memory subject label must be text.");
  }
}

function assertJsonValue(value: unknown, label: string): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertJsonValue(entry, label);
    return;
  }
  if (isRecord(value)) {
    for (const entry of Object.values(value)) assertJsonValue(entry, label);
    return;
  }
  throw new TypeError(`${label} must be valid JSON data.`);
}

function assertIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    throw new TypeError(`Memory ${label} must be a safe identifier.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) && Number.isFinite(Date.parse(value))
  );
}

function includes<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return typeof value === "string" && values.includes(value as T);
}
