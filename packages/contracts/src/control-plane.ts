import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const CONTROL_PLANE_SESSION_CONTRACT_VERSION = "2026-08-13.1" as const;

/**
 * An authenticated local session contains scope asserted by the Electron
 * control plane. It deliberately contains no bearer token or header values.
 */
export interface AuthenticatedControlPlaneSessionV2 {
  readonly authenticatedAt: string;
  readonly capabilities: readonly ControlPlaneCapabilityV2[];
  readonly contractVersion: typeof CONTROL_PLANE_SESSION_CONTRACT_VERSION;
  readonly deviceId: string;
  readonly expiresAt: string;
  readonly processInstanceId: string;
  readonly sessionId: string;
  readonly scope: CanonicalScopeV2;
  readonly transport: "electron-ipc" | "loopback";
}

export type ControlPlaneCapabilityV2 =
  | "action.approve"
  | "action.read"
  | "artifact.create"
  | "artifact.read"
  | "chat.stream"
  | "developer.configure"
  | "developer.read"
  | "memory.read"
  | "memory.write"
  | "microsoft.configure"
  | "microsoft.read"
  | "preferences.write"
  | "provider.configure"
  | "schedule.configure"
  | "schedule.read"
  | "workspace.configure"
  | "workspace.read";

export function assertAuthenticatedControlPlaneSessionV2(
  value: unknown,
): asserts value is AuthenticatedControlPlaneSessionV2 {
  if (!isRecord(value))
    throw new TypeError("Control-plane session is required.");
  assertExactKeys(
    value,
    [
      "authenticatedAt",
      "capabilities",
      "contractVersion",
      "deviceId",
      "expiresAt",
      "processInstanceId",
      "sessionId",
      "scope",
      "transport",
    ],
    "Control-plane session",
  );
  if (value.contractVersion !== CONTROL_PLANE_SESSION_CONTRACT_VERSION) {
    throw new TypeError("Unsupported control-plane session contract.");
  }
  assertIdentifier(value.sessionId, "Control-plane sessionId");
  assertIdentifier(value.deviceId, "Control-plane deviceId");
  assertIdentifier(value.processInstanceId, "Control-plane processInstanceId");
  assertCanonicalScopeV2(value.scope, "Control-plane scope");
  assertTimestamp(value.authenticatedAt, "Control-plane authenticatedAt");
  assertTimestamp(value.expiresAt, "Control-plane expiresAt");
  if (Date.parse(value.expiresAt) <= Date.parse(value.authenticatedAt)) {
    throw new TypeError(
      "Control-plane session expiry must be after authentication.",
    );
  }
  if (value.transport !== "electron-ipc" && value.transport !== "loopback") {
    throw new TypeError("Control-plane session transport is unsupported.");
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.length === 0) {
    throw new TypeError("Control-plane session capabilities are required.");
  }
  const allowed = new Set<ControlPlaneCapabilityV2>([
    "action.approve",
    "action.read",
    "artifact.create",
    "artifact.read",
    "chat.stream",
    "developer.configure",
    "developer.read",
    "memory.read",
    "memory.write",
    "microsoft.configure",
    "microsoft.read",
    "preferences.write",
    "provider.configure",
    "schedule.configure",
    "schedule.read",
    "workspace.configure",
    "workspace.read",
  ]);
  const seen = new Set<string>();
  for (const capability of value.capabilities) {
    if (
      typeof capability !== "string" ||
      !allowed.has(capability as ControlPlaneCapabilityV2)
    ) {
      throw new TypeError("Control-plane session capability is unsupported.");
    }
    if (seen.has(capability)) {
      throw new TypeError("Control-plane session capabilities must be unique.");
    }
    seen.add(capability);
  }
}
