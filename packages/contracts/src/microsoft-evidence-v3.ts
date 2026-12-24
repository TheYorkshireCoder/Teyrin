import {
  FOUNDATION_HARDENING_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const MICROSOFT_EVIDENCE_V3_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;

export interface MicrosoftEvidenceRootCursorV3 {
  readonly connectionId: string;
  readonly cursor?: string;
  readonly rootId: string;
  readonly scope: CanonicalScopeV2;
  readonly selected: boolean;
  readonly syncedAt?: string;
}

export interface MicrosoftEvidenceRecordV3 {
  readonly checksum: string;
  readonly connectionId: string;
  readonly deletedAt?: string;
  readonly permissionStatus: "active" | "revoked";
  readonly rootId: string;
  readonly scope: CanonicalScopeV2;
  readonly sourceId: string;
  readonly versionId: string;
}

/** A durable baseline proves what a persisted delta cursor was calculated from. */
export interface MicrosoftEvidenceBaselineV3 {
  readonly recordCount: number;
  readonly recordsHash: string;
  readonly rootId: string;
  readonly syncedAt: string;
}

export interface MicrosoftEvidenceStateV3 {
  readonly baselines: readonly MicrosoftEvidenceBaselineV3[];
  readonly contractVersion: typeof MICROSOFT_EVIDENCE_V3_CONTRACT_VERSION;
  readonly records: readonly MicrosoftEvidenceRecordV3[];
  readonly roots: readonly MicrosoftEvidenceRootCursorV3[];
}

export function assertMicrosoftEvidenceStateV3(
  value: unknown,
): asserts value is MicrosoftEvidenceStateV3 {
  if (!isRecord(value))
    throw new TypeError("Microsoft evidence state is required.");
  assertExactKeys(
    value,
    ["baselines", "contractVersion", "records", "roots"],
    "Microsoft evidence state",
  );
  if (value.contractVersion !== MICROSOFT_EVIDENCE_V3_CONTRACT_VERSION) {
    throw new TypeError("Unsupported Microsoft evidence v3 contract.");
  }
  if (
    !Array.isArray(value.roots) ||
    !Array.isArray(value.records) ||
    !Array.isArray(value.baselines)
  ) {
    throw new TypeError(
      "Microsoft evidence roots, records, and baselines are required.",
    );
  }
  const roots = new Map<string, MicrosoftEvidenceRootCursorV3>();
  for (const root of value.roots) {
    assertMicrosoftEvidenceRootCursorV3(root);
    if (roots.has(root.rootId))
      throw new TypeError("Microsoft evidence root IDs must be unique.");
    roots.set(root.rootId, root);
  }
  const recordCounts = new Map<string, number>();
  for (const record of value.records) {
    assertMicrosoftEvidenceRecordV3(record);
    const root = roots.get(record.rootId);
    if (!root || !root.selected || root.connectionId !== record.connectionId) {
      throw new TypeError(
        "Microsoft evidence record must belong to a selected root.",
      );
    }
    if (
      root.scope.tenantId !== record.scope.tenantId ||
      root.scope.userId !== record.scope.userId ||
      root.scope.workspaceId !== record.scope.workspaceId
    ) {
      throw new TypeError(
        "Microsoft evidence record scope must match its root.",
      );
    }
    recordCounts.set(record.rootId, (recordCounts.get(record.rootId) ?? 0) + 1);
  }
  const baselines = new Map<string, MicrosoftEvidenceBaselineV3>();
  for (const baseline of value.baselines) {
    assertMicrosoftEvidenceBaselineV3(baseline);
    if (baselines.has(baseline.rootId))
      throw new TypeError("Microsoft evidence baselines must be unique.");
    baselines.set(baseline.rootId, baseline);
    if ((recordCounts.get(baseline.rootId) ?? 0) !== baseline.recordCount) {
      throw new TypeError(
        "Microsoft evidence baseline recordCount does not match durable records.",
      );
    }
  }
  for (const root of roots.values()) {
    if (root.cursor !== undefined && !baselines.has(root.rootId)) {
      throw new TypeError(
        "A Microsoft delta cursor requires a durable evidence baseline.",
      );
    }
  }
}

function assertMicrosoftEvidenceRootCursorV3(
  value: unknown,
): asserts value is MicrosoftEvidenceRootCursorV3 {
  if (!isRecord(value))
    throw new TypeError("Microsoft evidence root is invalid.");
  assertExactKeys(
    value,
    ["connectionId", "cursor", "rootId", "scope", "selected", "syncedAt"],
    "Microsoft evidence root",
  );
  assertIdentifier(value.connectionId, "Microsoft evidence connectionId");
  assertIdentifier(value.rootId, "Microsoft evidence rootId");
  assertCanonicalScopeV2(value.scope, "Microsoft evidence root scope");
  if (typeof value.selected !== "boolean")
    throw new TypeError("Microsoft evidence root selected must be boolean.");
  if (
    value.cursor !== undefined &&
    (typeof value.cursor !== "string" || value.cursor.length === 0)
  ) {
    throw new TypeError("Microsoft evidence cursor is invalid.");
  }
  if (value.syncedAt !== undefined)
    assertTimestamp(value.syncedAt, "Microsoft evidence root syncedAt");
}

function assertMicrosoftEvidenceRecordV3(
  value: unknown,
): asserts value is MicrosoftEvidenceRecordV3 {
  if (!isRecord(value))
    throw new TypeError("Microsoft evidence record is invalid.");
  assertExactKeys(
    value,
    [
      "checksum",
      "connectionId",
      "deletedAt",
      "permissionStatus",
      "rootId",
      "scope",
      "sourceId",
      "versionId",
    ],
    "Microsoft evidence record",
  );
  for (const key of [
    "connectionId",
    "rootId",
    "sourceId",
    "versionId",
  ] as const) {
    assertIdentifier(value[key], `Microsoft evidence ${key}`);
  }
  assertCanonicalScopeV2(value.scope, "Microsoft evidence record scope");
  assertSha256(value.checksum, "Microsoft evidence checksum");
  if (
    value.permissionStatus !== "active" &&
    value.permissionStatus !== "revoked"
  ) {
    throw new TypeError("Microsoft evidence permission status is invalid.");
  }
  if (value.deletedAt !== undefined)
    assertTimestamp(value.deletedAt, "Microsoft evidence deletedAt");
}

function assertMicrosoftEvidenceBaselineV3(
  value: unknown,
): asserts value is MicrosoftEvidenceBaselineV3 {
  if (!isRecord(value))
    throw new TypeError("Microsoft evidence baseline is invalid.");
  assertExactKeys(
    value,
    ["recordCount", "recordsHash", "rootId", "syncedAt"],
    "Microsoft evidence baseline",
  );
  assertIdentifier(value.rootId, "Microsoft evidence baseline rootId");
  if (
    typeof value.recordCount !== "number" ||
    !Number.isSafeInteger(value.recordCount) ||
    value.recordCount < 0
  ) {
    throw new TypeError("Microsoft evidence baseline recordCount is invalid.");
  }
  assertSha256(value.recordsHash, "Microsoft evidence recordsHash");
  assertTimestamp(value.syncedAt, "Microsoft evidence baseline syncedAt");
}
