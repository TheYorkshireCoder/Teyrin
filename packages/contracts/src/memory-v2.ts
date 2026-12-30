import type {
  DataClassification,
  MemoryScope,
  MemoryStatus,
} from "./memory.js";
import {
  FOUNDATION_HARDENING_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const MEMORY_DURABLE_V2_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;

export interface DurableMemoryEventV2 {
  readonly contentHash: string;
  readonly contractVersion: typeof MEMORY_DURABLE_V2_CONTRACT_VERSION;
  readonly eventHash: string;
  readonly id: string;
  readonly occurredAt: string;
  readonly previousHash?: string;
  readonly recordId: string;
  readonly scope: CanonicalScopeV2;
  readonly sequence: number;
  readonly type:
    | "memory.candidate_created"
    | "memory.committed"
    | "memory.confirmed"
    | "memory.deleted"
    | "memory.disputed"
    | "memory.expired"
    | "memory.rejected"
    | "memory.restored"
    | "memory.superseded";
}

export interface DurableMemoryRecordV2 {
  readonly contentHash: string;
  readonly id: string;
  readonly memoryScope: MemoryScope;
  readonly scope: CanonicalScopeV2;
  readonly sensitivity: DataClassification;
  readonly status: MemoryStatus;
  readonly updatedAt: string;
}

export interface MemoryDurableSnapshotV2 {
  readonly contractVersion: typeof MEMORY_DURABLE_V2_CONTRACT_VERSION;
  readonly events: readonly DurableMemoryEventV2[];
  readonly exportedAt: string;
  readonly records: readonly DurableMemoryRecordV2[];
  readonly scope: CanonicalScopeV2;
}

export function assertMemoryDurableSnapshotV2(
  value: unknown,
): asserts value is MemoryDurableSnapshotV2 {
  if (!isRecord(value))
    throw new TypeError("Memory durable snapshot is required.");
  assertExactKeys(
    value,
    ["contractVersion", "events", "exportedAt", "records", "scope"],
    "Memory durable snapshot",
  );
  if (value.contractVersion !== MEMORY_DURABLE_V2_CONTRACT_VERSION) {
    throw new TypeError("Unsupported memory durable v2 contract.");
  }
  assertCanonicalScopeV2(value.scope, "Memory durable snapshot scope");
  assertTimestamp(value.exportedAt, "Memory durable snapshot exportedAt");
  if (!Array.isArray(value.events) || !Array.isArray(value.records)) {
    throw new TypeError(
      "Memory durable snapshot events and records are required.",
    );
  }
  for (const event of value.events) {
    assertDurableMemoryEventV2(event);
    assertMatchingSnapshotScope(event.scope, value.scope, "Memory event scope");
  }
  for (const record of value.records) {
    assertDurableMemoryRecordV2(record);
    assertMatchingSnapshotScope(
      record.scope,
      value.scope,
      "Memory record scope",
    );
  }
}

function assertDurableMemoryEventV2(
  value: unknown,
): asserts value is DurableMemoryEventV2 {
  if (!isRecord(value)) throw new TypeError("Durable memory event is invalid.");
  assertExactKeys(
    value,
    [
      "contentHash",
      "contractVersion",
      "eventHash",
      "id",
      "occurredAt",
      "previousHash",
      "recordId",
      "scope",
      "sequence",
      "type",
    ],
    "Durable memory event",
  );
  if (value.contractVersion !== MEMORY_DURABLE_V2_CONTRACT_VERSION)
    throw new TypeError("Unsupported durable memory event contract.");
  for (const key of ["id", "recordId"] as const)
    assertIdentifier(value[key], `Durable memory event ${key}`);
  assertCanonicalScopeV2(value.scope, "Durable memory event scope");
  assertTimestamp(value.occurredAt, "Durable memory event occurredAt");
  assertPositiveInteger(value.sequence, "Durable memory event sequence");
  assertSha256(value.contentHash, "Durable memory event contentHash");
  assertSha256(value.eventHash, "Durable memory event eventHash");
  if (value.previousHash !== undefined)
    assertSha256(value.previousHash, "Durable memory event previousHash");
  if (
    ![
      "memory.candidate_created",
      "memory.committed",
      "memory.confirmed",
      "memory.deleted",
      "memory.disputed",
      "memory.expired",
      "memory.rejected",
      "memory.restored",
      "memory.superseded",
    ].includes(String(value.type))
  ) {
    throw new TypeError("Durable memory event type is unsupported.");
  }
}

function assertDurableMemoryRecordV2(
  value: unknown,
): asserts value is DurableMemoryRecordV2 {
  if (!isRecord(value))
    throw new TypeError("Durable memory record is invalid.");
  assertExactKeys(
    value,
    [
      "contentHash",
      "id",
      "memoryScope",
      "scope",
      "sensitivity",
      "status",
      "updatedAt",
    ],
    "Durable memory record",
  );
  assertIdentifier(value.id, "Durable memory record id");
  assertCanonicalScopeV2(value.scope, "Durable memory record scope");
  assertSha256(value.contentHash, "Durable memory record contentHash");
  assertTimestamp(value.updatedAt, "Durable memory record updatedAt");
  if (
    !isRecord(value.memoryScope) ||
    typeof value.memoryScope.type !== "string" ||
    typeof value.memoryScope.scopeId !== "string"
  ) {
    throw new TypeError("Durable memory record memoryScope is invalid.");
  }
  if (
    !["public", "internal", "confidential", "restricted"].includes(
      String(value.sensitivity),
    )
  ) {
    throw new TypeError("Durable memory record sensitivity is unsupported.");
  }
  if (
    ![
      "candidate",
      "active",
      "deleted",
      "disputed",
      "expired",
      "superseded",
    ].includes(String(value.status))
  ) {
    throw new TypeError("Durable memory record status is unsupported.");
  }
}

function assertMatchingSnapshotScope(
  actual: CanonicalScopeV2,
  expected: CanonicalScopeV2,
  label: string,
): void {
  if (
    actual.tenantId !== expected.tenantId ||
    actual.userId !== expected.userId ||
    actual.workspaceId !== expected.workspaceId
  ) {
    throw new TypeError(`${label} does not match durable snapshot scope.`);
  }
}
