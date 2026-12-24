import { safeStorage } from "electron";
import { join } from "node:path";
import type { CanonicalScopeV2 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

export async function createDesktopMicrosoftSecretBroker(
  userDataDirectory: string,
  scope: CanonicalScopeV2,
) {
  const { EncryptedFileMicrosoftSecretBroker } =
    await import("@teyrin/secret-broker");
  return new EncryptedFileMicrosoftSecretBroker({
    ...(scope.workspaceId === "founder_workspace"
      ? {}
      : { binding: `${scope.tenantId}:${scope.userId}:${scope.workspaceId}` }),
    directory:
      scope.workspaceId === "founder_workspace"
        ? join(userDataDirectory, "secure", "microsoft")
        : join(
            userDataDirectory,
            "secure",
            "workspaces",
            scope.workspaceId,
            "microsoft",
          ),
    encryption: {
      available: () => safeStorage.isEncryptionAvailable(),
      decrypt: (encrypted) => safeStorage.decryptString(encrypted),
      encrypt: (plaintext) => safeStorage.encryptString(plaintext),
    },
  });
}
