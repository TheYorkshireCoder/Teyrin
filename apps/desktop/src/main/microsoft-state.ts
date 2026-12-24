import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { MicrosoftEvidenceState } from "@teyrin/microsoft-evidence" with {
  "resolution-mode": "import",
};

import type { MicrosoftConfigurationInput } from "./microsoft-ipc.js";

export interface MicrosoftStateScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
}

export interface StoredMicrosoftConnection {
  readonly capabilities: readonly ("files" | "identity" | "mail" | "sites")[];
  readonly connectedAt: string;
  readonly displayName: string;
  readonly externalTenantId: string;
  readonly externalUserId: string;
  readonly grantedScopes: readonly string[];
  readonly id: string;
  readonly provider: "microsoft";
  readonly scope: MicrosoftStateScope;
  readonly status: "connected" | "needs_reauthorisation" | "revoked";
  readonly userPrincipalName: string;
}

export interface MicrosoftRuntimeState {
  readonly configuration?: MicrosoftConfigurationInput;
  readonly connections: readonly StoredMicrosoftConnection[];
  readonly evidence?: MicrosoftEvidenceState;
  readonly version: 1;
}

export interface MicrosoftStateCipher {
  decryptString(value: Buffer): string;
  encryptString(value: string): Buffer;
  isEncryptionAvailable(): boolean;
}

export async function readMicrosoftState(
  path: string,
  cipher: MicrosoftStateCipher,
  scope: MicrosoftStateScope,
): Promise<MicrosoftRuntimeState> {
  requireMicrosoftStateEncryption(cipher);
  try {
    const envelope = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (
      !isRecord(envelope) ||
      !hasOnlyKeys(envelope, ["ciphertext", "version"]) ||
      envelope.version !== 1 ||
      typeof envelope.ciphertext !== "string"
    ) {
      throw new Error("Invalid Microsoft state envelope.");
    }
    const plaintext = cipher.decryptString(
      Buffer.from(envelope.ciphertext, "base64"),
    );
    const state = JSON.parse(plaintext) as unknown;
    if (!validMicrosoftState(state, scope)) {
      throw new Error("Invalid Microsoft state.");
    }
    if (state.evidence) {
      const { validateEvidenceState } =
        await import("@teyrin/microsoft-evidence");
      return {
        ...state,
        evidence: validateEvidenceState(state.evidence, scope),
      };
    }
    return state;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return { connections: [], version: 1 };
    }
    throw error;
  }
}

export async function writeMicrosoftState(
  path: string,
  state: MicrosoftRuntimeState,
  cipher: MicrosoftStateCipher,
  scope: MicrosoftStateScope,
): Promise<void> {
  requireMicrosoftStateEncryption(cipher);
  if (!validMicrosoftState(state, scope)) {
    throw new Error("Invalid Microsoft state.");
  }
  await mkdir(dirname(path), { recursive: true });
  const ciphertext = cipher
    .encryptString(JSON.stringify(state))
    .toString("base64");
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ ciphertext, version: 1 }), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function requireMicrosoftStateEncryption(
  cipher: MicrosoftStateCipher,
): void {
  if (!cipher.isEncryptionAvailable()) {
    throw new Error("Operating-system secure storage is unavailable.");
  }
}

function validMicrosoftState(
  value: unknown,
  scope: MicrosoftStateScope,
): value is MicrosoftRuntimeState {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      "configuration",
      "connections",
      "evidence",
      "version",
    ]) &&
    value.version === 1 &&
    Array.isArray(value.connections) &&
    value.connections.every((connection) =>
      validConnection(connection, scope),
    ) &&
    (value.evidence === undefined || isRecord(value.evidence)) &&
    (value.configuration === undefined ||
      (isRecord(value.configuration) &&
        hasOnlyKeys(value.configuration, ["clientId", "tenantId"]) &&
        typeof value.configuration.clientId === "string" &&
        uuid(value.configuration.clientId) &&
        typeof value.configuration.tenantId === "string" &&
        isValidMicrosoftTenantId(value.configuration.tenantId)))
  );
}

function validConnection(
  value: unknown,
  scope: MicrosoftStateScope,
): value is StoredMicrosoftConnection {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      "capabilities",
      "connectedAt",
      "displayName",
      "externalTenantId",
      "externalUserId",
      "grantedScopes",
      "id",
      "provider",
      "scope",
      "status",
      "userPrincipalName",
    ]) &&
    typeof value.id === "string" &&
    value.id.startsWith("conn_ms_") &&
    value.provider === "microsoft" &&
    typeof value.connectedAt === "string" &&
    !Number.isNaN(Date.parse(value.connectedAt)) &&
    typeof value.displayName === "string" &&
    typeof value.externalTenantId === "string" &&
    typeof value.externalUserId === "string" &&
    typeof value.userPrincipalName === "string" &&
    ["connected", "needs_reauthorisation", "revoked"].includes(
      String(value.status),
    ) &&
    Array.isArray(value.capabilities) &&
    value.capabilities.every((capability) =>
      ["identity", "mail", "files", "sites"].includes(String(capability)),
    ) &&
    Array.isArray(value.grantedScopes) &&
    value.grantedScopes.every((grant) => typeof grant === "string") &&
    isRecord(value.scope) &&
    hasOnlyKeys(value.scope, ["tenantId", "userId", "workspaceId"]) &&
    value.scope.tenantId === scope.tenantId &&
    value.scope.userId === scope.userId &&
    value.scope.workspaceId === scope.workspaceId
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const permitted = new Set(allowed);
  return Object.keys(value).every((key) => permitted.has(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}

function isValidMicrosoftTenantId(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (
    trimmed === "common" ||
    trimmed === "organizations" ||
    trimmed === "consumers"
  ) {
    return true;
  }
  return uuid(value);
}

function uuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}
