import { safeStorage } from "electron";
import { join } from "node:path";
import type { CanonicalScopeV2 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import {
  getDesktopCloudConnectorTokenAuthority,
  type CloudConnectorTokenAuthorityV1,
} from "./cloud-connector-token-vault.js";
import { CloudAwareMicrosoftSecretBroker } from "./microsoft-cloud-token-broker.js";

export async function createDesktopMicrosoftSecretBroker(
  userDataDirectory: string,
  scope: CanonicalScopeV2,
  cloudTokenAuthority: CloudConnectorTokenAuthorityV1 = getDesktopCloudConnectorTokenAuthority(),
) {
  const { EncryptedFileMicrosoftSecretBroker } =
    await import("@teyrin/secret-broker");
  const local = new EncryptedFileMicrosoftSecretBroker({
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
  return new CloudAwareMicrosoftSecretBroker(local, cloudTokenAuthority);
}
