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

export const LOCAL_STATE_V2_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;

export type LocalStateKindV2 =
  | "cache_metadata"
  | "conversation"
  | "memory"
  | "microsoft_evidence"
  | "task_events";

export interface LocalEncryptedStateEnvelopeV2 {
  readonly algorithm: "aes-256-gcm";
  readonly ciphertext: string;
  readonly contractVersion: typeof LOCAL_STATE_V2_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly keyId: string;
  readonly nonce: string;
  readonly payloadHash: string;
  readonly recordId: string;
  readonly scope: CanonicalScopeV2;
  readonly stateKind: LocalStateKindV2;
  readonly updatedAt: string;
}

export interface LocalStateMigrationV2 {
  readonly appliedAt: string;
  readonly fromVersion: number;
  readonly migrationId: string;
  readonly stateKind: LocalStateKindV2;
  readonly toVersion: number;
}

export function assertLocalEncryptedStateEnvelopeV2(
  value: unknown,
): asserts value is LocalEncryptedStateEnvelopeV2 {
  if (!isRecord(value))
    throw new TypeError("Local state envelope is required.");
  assertExactKeys(
    value,
    [
      "algorithm",
      "ciphertext",
      "contractVersion",
      "createdAt",
      "keyId",
      "nonce",
      "payloadHash",
      "recordId",
      "scope",
      "stateKind",
      "updatedAt",
    ],
    "Local state envelope",
  );
  if (value.contractVersion !== LOCAL_STATE_V2_CONTRACT_VERSION) {
    throw new TypeError("Unsupported local state contract.");
  }
  if (value.algorithm !== "aes-256-gcm") {
    throw new TypeError("Local state encryption algorithm is unsupported.");
  }
  for (const key of ["keyId", "recordId"] as const) {
    assertIdentifier(value[key], `Local state ${key}`);
  }
  for (const key of ["ciphertext", "nonce"] as const) {
    if (typeof value[key] !== "string" || value[key].length < 16) {
      throw new TypeError(`Local state ${key} is invalid.`);
    }
  }
  assertCanonicalScopeV2(value.scope, "Local state scope");
  assertSha256(value.payloadHash, "Local state payloadHash");
  assertTimestamp(value.createdAt, "Local state createdAt");
  assertTimestamp(value.updatedAt, "Local state updatedAt");
  if (Date.parse(value.updatedAt) < Date.parse(value.createdAt)) {
    throw new TypeError("Local state updatedAt cannot precede createdAt.");
  }
  assertStateKind(value.stateKind);
}

export function assertLocalStateMigrationV2(
  value: unknown,
): asserts value is LocalStateMigrationV2 {
  if (!isRecord(value))
    throw new TypeError("Local state migration is required.");
  assertExactKeys(
    value,
    ["appliedAt", "fromVersion", "migrationId", "stateKind", "toVersion"],
    "Local state migration",
  );
  assertTimestamp(value.appliedAt, "Local state migration appliedAt");
  assertIdentifier(value.migrationId, "Local state migrationId");
  assertPositiveInteger(value.fromVersion, "Local state fromVersion");
  assertPositiveInteger(value.toVersion, "Local state toVersion");
  if (value.toVersion <= value.fromVersion) {
    throw new TypeError("Local state migration must advance the version.");
  }
  assertStateKind(value.stateKind);
}

function assertStateKind(value: unknown): asserts value is LocalStateKindV2 {
  if (
    value !== "cache_metadata" &&
    value !== "conversation" &&
    value !== "memory" &&
    value !== "microsoft_evidence" &&
    value !== "task_events"
  ) {
    throw new TypeError("Local state kind is unsupported.");
  }
}
