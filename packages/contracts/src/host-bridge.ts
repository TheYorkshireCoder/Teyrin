/**
 * Canonical contracts for the local host bridge. These messages intentionally
 * expose named capabilities rather than a command or executable field.
 */
import type { SandboxExecutionResult } from "./sandbox.js";

export const HOST_BRIDGE_CONTRACT_VERSION = "2026-08-11" as const;

export type HostBridgeCapability = "filesystem.read" | "sandbox.execute_recipe";

export interface HostBridgeScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
}

export interface DeviceRegistration {
  readonly appVersion: string;
  readonly deviceId: string;
  readonly protocolVersions: readonly [typeof HOST_BRIDGE_CONTRACT_VERSION];
  readonly scope: HostBridgeScope;
}

export interface DeviceHealth {
  readonly appVersion: string;
  readonly deviceId: string;
  readonly protocolVersion: typeof HOST_BRIDGE_CONTRACT_VERSION;
  readonly status: "ready" | "stopped";
}

/** A grant descriptor is safe to send to the control plane; it never exposes a local path. */
export interface CapabilityGrant {
  readonly capabilities: readonly HostBridgeCapability[];
  readonly expiresAt: string;
  readonly grantId: string;
  readonly scope: HostBridgeScope;
}

export interface FilesystemGrant extends CapabilityGrant {
  readonly capabilities: readonly ["filesystem.read"];
}

export interface SandboxExecutionGrant extends CapabilityGrant {
  readonly capabilities: readonly ["sandbox.execute_recipe"];
}

export interface FilesystemReadRequest {
  readonly capability: "filesystem.read";
  readonly grantId: string;
  readonly relativePath: string;
}

export interface SandboxExecuteRecipeRequest {
  readonly capability: "sandbox.execute_recipe";
  readonly egress: "none";
  readonly grantId: string;
  readonly inputText: string;
  readonly recipe: "document.text-normalise-v1";
}

export type LocalBridgeRequest =
  FilesystemReadRequest | SandboxExecuteRecipeRequest;

export interface LocalCapabilityRequest {
  readonly contractVersion: typeof HOST_BRIDGE_CONTRACT_VERSION;
  readonly expiresAt: string;
  readonly idempotencyKey: string;
  readonly nonce: string;
  readonly request: LocalBridgeRequest;
  readonly scope: HostBridgeScope;
  readonly taskId: string;
}

export interface FilesystemReadResponse {
  readonly content: string;
  readonly requestId: string;
  readonly sizeBytes: number;
}

export interface SandboxExecutionResponse {
  readonly requestId: string;
  readonly result: SandboxExecutionResult;
}

export type LocalCapabilityResponse =
  FilesystemReadResponse | SandboxExecutionResponse;

export interface LocalBridgeAuditEvent {
  readonly capability: HostBridgeCapability;
  readonly deviceId: string;
  readonly grantId: string;
  readonly occurredAt: string;
  readonly outcome: "denied" | "succeeded";
  readonly reason?: string;
  readonly requestId: string;
  readonly scope: HostBridgeScope;
  readonly taskId: string;
}
