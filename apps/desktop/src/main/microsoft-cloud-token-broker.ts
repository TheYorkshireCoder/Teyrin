import type {
  FetchImplementation,
  SecretBroker,
} from "@teyrin/microsoft-connector" with {
  "resolution-mode": "import",
};

import type { CloudConnectorTokenAuthorityV1 } from "./cloud-connector-token-vault.js";

/**
 * Single-Authority Cloud Token Vault wrapper around Desktop's local Microsoft
 * `SecretBroker` (Finding 4).
 *
 * When `"microsoft_365"` is promoted to Teyrin Cloud:
 * - `issueMicrosoftAccessToken()` fetches short-lived access tokens strictly
 *   from `POST /v1/cloud-connectors/microsoft_365/access-token` (cached in
 *   memory until 60s before `expiresAt`) and NEVER calls Microsoft Entra's
 *   token endpoint with Desktop's stale local refresh token.
 * - `createCloudAwareMicrosoftFetch()` intercepts HTTP 401 responses from
 *   Microsoft Graph while promoted, forces a single cloud refresh
 *   (`forceRefresh: true`), and retries the Graph call once.
 * - When `"microsoft_365"` is NOT promoted (or after `/demote` hands the latest
 *   rotated refresh token back into local `safeStorage`), all calls delegate
 *   directly to the local `SecretBroker`.
 */

const MICROSOFT_CLOUD_CONNECTOR_ID = "microsoft_365";

export class CloudAwareMicrosoftSecretBroker implements SecretBroker {
  readonly #cloudTokenAuthority: CloudConnectorTokenAuthorityV1;
  readonly #local: SecretBroker;

  public constructor(
    local: SecretBroker,
    cloudTokenAuthority: CloudConnectorTokenAuthorityV1,
  ) {
    this.#local = local;
    this.#cloudTokenAuthority = cloudTokenAuthority;
  }

  public storeMicrosoftRefreshCredential(
    input: Parameters<SecretBroker["storeMicrosoftRefreshCredential"]>[0],
  ): Promise<void> {
    return this.#local.storeMicrosoftRefreshCredential(input);
  }

  public replaceMicrosoftRefreshCredential(
    input: Parameters<SecretBroker["replaceMicrosoftRefreshCredential"]>[0],
    persistPublicState: Parameters<
      SecretBroker["replaceMicrosoftRefreshCredential"]
    >[1],
  ): Promise<void> {
    return this.#local.replaceMicrosoftRefreshCredential(
      input,
      persistPublicState,
    );
  }

  public async issueMicrosoftAccessToken(input: {
    readonly connectionId: string;
    readonly requestedScopes: readonly string[];
  }): Promise<{ readonly accessToken: string; readonly expiresAt: string }> {
    const promotedId =
      await this.#cloudTokenAuthority.resolvePromotedConnectorId({
        connectionId: input.connectionId,
        connectorId: MICROSOFT_CLOUD_CONNECTOR_ID,
      });
    if (promotedId) {
      return this.#cloudTokenAuthority.getAccessToken(promotedId);
    }
    return this.#local.issueMicrosoftAccessToken(input);
  }

  public revokeMicrosoftCredential(connectionId: string): Promise<void> {
    this.#cloudTokenAuthority.invalidate(MICROSOFT_CLOUD_CONNECTOR_ID);
    return this.#local.revokeMicrosoftCredential(connectionId);
  }
}

/**
 * Wraps Microsoft Graph HTTP requests so that if a cached cloud-issued access
 * token receives HTTP 401 while `"microsoft_365"` is promoted, Desktop calls
 * `POST /v1/cloud-connectors/microsoft_365/access-token` with
 * `{ forceRefresh: true }` and retries the request once cleanly.
 */
export function createCloudAwareMicrosoftFetch(
  cloudTokenAuthority: CloudConnectorTokenAuthorityV1,
  baseFetch: FetchImplementation = (input, init) => fetch(input, init),
  connectionId?: string,
): FetchImplementation {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (response.status !== 401) {
      return response;
    }
    const headers = new Headers(init?.headers);
    const existingAuth = headers.get("authorization");
    if (!existingAuth || !/^bearer\s+/iu.test(existingAuth)) {
      return response;
    }
    const promotedId = await cloudTokenAuthority.resolvePromotedConnectorId({
      ...(connectionId ? { connectionId } : {}),
      connectorId: MICROSOFT_CLOUD_CONNECTOR_ID,
    });
    if (!promotedId) {
      return response;
    }
    let fresh: { readonly accessToken: string; readonly expiresAt: string };
    try {
      fresh = await cloudTokenAuthority.getAccessToken(promotedId, {
        forceRefresh: true,
      });
    } catch {
      return response;
    }
    if (!fresh.accessToken || `Bearer ${fresh.accessToken}` === existingAuth) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    const retryHeaders = new Headers(init?.headers);
    retryHeaders.set("authorization", `Bearer ${fresh.accessToken}`);
    return baseFetch(input, {
      ...init,
      headers: retryHeaders,
    });
  };
}

/** Extracts a valid Microsoft tenant ID/mode from an Entra token endpoint URL. */
export function extractMicrosoftTenantIdFromTokenEndpoint(
  tokenEndpoint: string | undefined,
): string | undefined {
  if (!tokenEndpoint) return undefined;
  try {
    const parsed = new URL(tokenEndpoint);
    if (parsed.hostname.toLowerCase() !== "login.microsoftonline.com") {
      return undefined;
    }
    const segments = parsed.pathname.split("/").filter(Boolean);
    const tenant = segments[0]?.trim();
    if (!tenant || tenant.length > 64) return undefined;
    return tenant;
  } catch {
    return undefined;
  }
}
