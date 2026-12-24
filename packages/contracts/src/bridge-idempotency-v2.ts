import {
  FOUNDATION_HARDENING_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertMatchingScope,
  assertSha256,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const BRIDGE_IDEMPOTENCY_V2_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;

export interface CapabilityRequestFingerprintV2 {
  readonly deviceId: string;
  readonly grantId: string;
  readonly requestHash: string;
  readonly scope: CanonicalScopeV2;
  readonly taskId: string;
}

export interface HostBridgeCapabilityRequestV2 {
  readonly capability: "filesystem.read" | "sandbox.execute_recipe";
  readonly contractVersion: typeof BRIDGE_IDEMPOTENCY_V2_CONTRACT_VERSION;
  readonly fingerprint: CapabilityRequestFingerprintV2;
  readonly idempotencyKey: string;
  readonly request: Readonly<Record<string, unknown>>;
}

export interface SandboxExecutionRequestV2 {
  readonly contractVersion: typeof BRIDGE_IDEMPOTENCY_V2_CONTRACT_VERSION;
  readonly egress: "none";
  readonly fingerprint: CapabilityRequestFingerprintV2;
  readonly idempotencyKey: string;
  readonly inputHash: string;
  readonly recipe: "document.text-normalise-v1";
}

export function assertHostBridgeCapabilityRequestV2(
  value: unknown,
): asserts value is HostBridgeCapabilityRequestV2 {
  if (!isRecord(value))
    throw new TypeError("Host bridge v2 request is required.");
  assertExactKeys(
    value,
    [
      "capability",
      "contractVersion",
      "fingerprint",
      "idempotencyKey",
      "request",
    ],
    "Host bridge v2 request",
  );
  if (value.contractVersion !== BRIDGE_IDEMPOTENCY_V2_CONTRACT_VERSION)
    throw new TypeError("Unsupported host bridge v2 contract.");
  if (
    value.capability !== "filesystem.read" &&
    value.capability !== "sandbox.execute_recipe"
  )
    throw new TypeError("Host bridge v2 capability is unsupported.");
  assertIdentifier(value.idempotencyKey, "Host bridge v2 idempotencyKey");
  assertCapabilityRequestFingerprintV2(value.fingerprint);
  if (!isRecord(value.request))
    throw new TypeError("Host bridge v2 request payload is required.");
  for (const unsafe of [
    "command",
    "environment",
    "executable",
    "mount",
    "path",
  ] as const) {
    if (unsafe in value.request)
      throw new TypeError(`Host bridge v2 request must not contain ${unsafe}.`);
  }
}

export function assertSandboxExecutionRequestV2(
  value: unknown,
): asserts value is SandboxExecutionRequestV2 {
  if (!isRecord(value)) throw new TypeError("Sandbox v2 request is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "egress",
      "fingerprint",
      "idempotencyKey",
      "inputHash",
      "recipe",
    ],
    "Sandbox v2 request",
  );
  if (value.contractVersion !== BRIDGE_IDEMPOTENCY_V2_CONTRACT_VERSION)
    throw new TypeError("Unsupported sandbox v2 contract.");
  if (
    value.egress !== "none" ||
    value.recipe !== "document.text-normalise-v1"
  ) {
    throw new TypeError("Sandbox v2 recipe and egress are fixed.");
  }
  assertIdentifier(value.idempotencyKey, "Sandbox v2 idempotencyKey");
  assertSha256(value.inputHash, "Sandbox v2 inputHash");
  assertCapabilityRequestFingerprintV2(value.fingerprint);
}

export function assertCapabilityRequestFingerprintV2(
  value: unknown,
): asserts value is CapabilityRequestFingerprintV2 {
  if (!isRecord(value))
    throw new TypeError("Capability request fingerprint is required.");
  assertExactKeys(
    value,
    ["deviceId", "grantId", "requestHash", "scope", "taskId"],
    "Capability request fingerprint",
  );
  for (const key of ["deviceId", "grantId", "taskId"] as const)
    assertIdentifier(value[key], `Capability request fingerprint ${key}`);
  assertSha256(value.requestHash, "Capability request fingerprint requestHash");
  assertCanonicalScopeV2(value.scope, "Capability request fingerprint scope");
}

export function assertFingerprintMatchesScopeV2(
  fingerprint: CapabilityRequestFingerprintV2,
  scope: CanonicalScopeV2,
): void {
  assertMatchingScope(
    fingerprint.scope,
    scope,
    "Capability request fingerprint scope",
  );
}
