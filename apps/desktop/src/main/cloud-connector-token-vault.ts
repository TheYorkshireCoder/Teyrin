import {
  fetchCloudConnectorAccessToken,
  normalizeCloudConnectorId,
  type CloudConnectorProviderKindV1,
} from "./cloud-connector-promotion.js";

/**
 * Single-Authority Cloud Token Vault client & in-memory short-lived access
 * token cache for Desktop OAuth connectors promoted to Teyrin Cloud.
 *
 * Security & rotation invariants (Finding 4):
 * - Whenever a refreshable OAuth connector (Microsoft 365, remote MCP OAuth,
 *   GitHub App OAuth) is promoted to Teyrin Cloud, Desktop fetches short-lived
 *   access tokens exclusively via `POST /v1/cloud-connectors/:id/access-token`
 *   instead of reusing its stale local refresh token against the upstream OAuth
 *   provider.
 * - Returned access tokens are cached strictly in main-process memory until
 *   60 seconds before `expiresAt`, or bypassed immediately when called with
 *   `forceRefresh: true` (e.g. after an upstream HTTP 401).
 * - Refresh tokens never leave the Cloud Token Vault until an explicit `/demote`
 *   handback writes the latest rotated refresh token back into OS safeStorage.
 */

export const CLOUD_TOKEN_CACHE_SKEW_MS = 60_000;
const FALLBACK_TOKEN_TTL_MS = 5 * 60_000;

export interface PromotedCloudConnectorBindingV1 {
  /** Connected on another computer, and used here with its sign-in. */
  readonly carried?: true;
  /** For GitHub and Microsoft: the one connection here it belongs to. */
  readonly connectionId?: string;
  readonly connectorId: string;
  readonly mcpServerId?: string;
  /** Whose copy it is. A new sync vault has a new owner. */
  readonly ownerId?: string;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly updatedAt: string;
  readonly usesCloudTokenVault: boolean;
}

export interface CloudConnectorTokenAuthorityV1 {
  /**
   * Fetches a short-lived access token for a promoted connector from Teyrin
   * Cloud, serving from main-process memory until 60s before `expiresAt`
   * unless `forceRefresh: true`.
   */
  getAccessToken(
    connectorId: string,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<{ readonly accessToken: string; readonly expiresAt: string }>;
  /** Clears any cached in-memory short-lived access token for this connector. */
  invalidate(connectorId: string): void;
  /**
   * Resolves the promoted Cloud Token Vault connector ID if the given desktop
   * connector or MCP server is currently promoted for single-authority OAuth
   * token issuance, or `undefined` when Desktop owns local refreshes.
   */
  resolvePromotedConnectorId(lookup: {
    readonly connectionId?: string;
    readonly connectorId?: string;
    readonly mcpServerId?: string;
  }): Promise<string | undefined>;
}

export interface CloudConnectorTokenVaultClientOptionsV1 {
  readonly deviceName?: string;
  readonly fetcher?: typeof fetch;
  readonly getAuthContext: () => Promise<
    | {
        readonly licenceToken: string;
        readonly ownerId: string;
        readonly serviceUrl: string;
      }
    | undefined
  >;
  readonly listBindings: () => Promise<
    readonly PromotedCloudConnectorBindingV1[]
  >;
  readonly now?: () => number;
  readonly platform?: "linux" | "macos" | "windows";
}

interface CachedCloudAccessToken {
  readonly accessToken: string;
  readonly expiresAtIso: string;
  readonly expiresAtMs: number;
}

function parseExpiresAtMs(
  raw: string | undefined,
  nowMs: number,
): { readonly iso: string; readonly ms: number } {
  if (raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return { iso: new Date(parsed).toISOString(), ms: parsed };
    }
  }
  const fallbackMs = nowMs + FALLBACK_TOKEN_TTL_MS;
  return { iso: new Date(fallbackMs).toISOString(), ms: fallbackMs };
}

export class CloudConnectorTokenVaultClient implements CloudConnectorTokenAuthorityV1 {
  readonly #cache = new Map<string, CachedCloudAccessToken>();
  readonly #inFlight = new Map<
    string,
    Promise<{ readonly accessToken: string; readonly expiresAt: string }>
  >();
  readonly #now: () => number;
  readonly #options: CloudConnectorTokenVaultClientOptionsV1;

  public constructor(options: CloudConnectorTokenVaultClientOptionsV1) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  public async resolvePromotedConnectorId(lookup: {
    readonly connectionId?: string;
    readonly connectorId?: string;
    readonly mcpServerId?: string;
  }): Promise<string | undefined> {
    const bindings = await this.#options.listBindings();
    if (bindings.length === 0) return undefined;

    if (lookup.mcpServerId) {
      const trimmedServerId = lookup.mcpServerId.trim();
      if (trimmedServerId) {
        const directMatch = bindings.find(
          (binding) =>
            binding.usesCloudTokenVault &&
            binding.mcpServerId === trimmedServerId,
        );
        if (directMatch) return directMatch.connectorId;
        try {
          const normalized = normalizeCloudConnectorId(trimmedServerId);
          const prefixed = normalizeCloudConnectorId(`mcp_${trimmedServerId}`);
          const idMatch = bindings.find(
            (binding) =>
              binding.usesCloudTokenVault &&
              (binding.connectorId === normalized ||
                binding.connectorId === prefixed),
          );
          if (idMatch) return idMatch.connectorId;
        } catch {
          // Server IDs may contain characters outside cloud connector ID rules.
        }
      }
    }

    if (lookup.connectorId) {
      try {
        const normalized = normalizeCloudConnectorId(lookup.connectorId);
        const match = bindings.find(
          (binding) =>
            binding.usesCloudTokenVault &&
            binding.connectorId === normalized &&
            // Another account signed in beside it has a sign-in of its own.
            (!binding.connectionId ||
              !lookup.connectionId ||
              binding.connectionId === lookup.connectionId),
        );
        if (match) return match.connectorId;
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  public async getAccessToken(
    connectorId: string,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<{ readonly accessToken: string; readonly expiresAt: string }> {
    const normalizedId = normalizeCloudConnectorId(connectorId);
    const forceRefresh = options?.forceRefresh === true;
    const nowMs = this.#now();

    if (forceRefresh) {
      this.#cache.delete(normalizedId);
    } else {
      const cached = this.#cache.get(normalizedId);
      if (cached && cached.expiresAtMs - nowMs > CLOUD_TOKEN_CACHE_SKEW_MS) {
        return {
          accessToken: cached.accessToken,
          expiresAt: cached.expiresAtIso,
        };
      }
    }

    const flightKey = `${normalizedId}:${forceRefresh ? "force" : "normal"}`;
    const existing = this.#inFlight.get(flightKey);
    if (existing) return existing;

    const promise = (async () => {
      const auth = await this.#options.getAuthContext();
      if (!auth) {
        throw new Error(
          "Teyrin Cloud session is unavailable to refresh this promoted connector.",
        );
      }
      const fetched = await fetchCloudConnectorAccessToken({
        connectorId: normalizedId,
        ...(this.#options.deviceName
          ? { deviceName: this.#options.deviceName }
          : {}),
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
        licenceToken: auth.licenceToken,
        ownerId: auth.ownerId,
        ...(this.#options.platform ? { platform: this.#options.platform } : {}),
        serviceUrl: auth.serviceUrl,
      });
      const expiry = parseExpiresAtMs(fetched.expiresAt, this.#now());
      this.#cache.set(normalizedId, {
        accessToken: fetched.accessToken,
        expiresAtIso: expiry.iso,
        expiresAtMs: expiry.ms,
      });
      return {
        accessToken: fetched.accessToken,
        expiresAt: expiry.iso,
      };
    })().finally(() => {
      this.#inFlight.delete(flightKey);
    });

    this.#inFlight.set(flightKey, promise);
    return promise;
  }

  public invalidate(connectorId: string): void {
    try {
      this.#cache.delete(normalizeCloudConnectorId(connectorId));
    } catch {
      this.#cache.delete(connectorId);
    }
  }

  public invalidateAll(): void {
    this.#cache.clear();
  }
}

type CloudTokenAuthorityProvider = () => Promise<
  CloudConnectorTokenAuthorityV1 | undefined
>;

let registeredDesktopAuthorityProvider: CloudTokenAuthorityProvider | undefined;

/**
 * Registers the active main-process `CloudSyncRuntime` token authority so
 * Microsoft 365, MCP OAuth, and GitHub OAuth runtimes can resolve promoted
 * connectors without introducing circular module dependencies.
 */
export function registerDesktopCloudTokenAuthorityProvider(
  provider: CloudTokenAuthorityProvider | undefined,
): void {
  registeredDesktopAuthorityProvider = provider;
}

const lazyDesktopCloudTokenAuthority: CloudConnectorTokenAuthorityV1 = {
  async getAccessToken(connectorId, options) {
    const active = await registeredDesktopAuthorityProvider?.();
    if (!active) {
      throw new Error(
        "Teyrin Cloud Token Vault is unavailable to refresh this promoted connector.",
      );
    }
    return active.getAccessToken(connectorId, options);
  },

  invalidate(connectorId) {
    const provider = registeredDesktopAuthorityProvider;
    if (!provider) return;
    void provider()
      .then((active) => active?.invalidate(connectorId))
      .catch(() => undefined);
  },

  async resolvePromotedConnectorId(lookup) {
    const active = await registeredDesktopAuthorityProvider?.();
    if (!active) return undefined;
    return active.resolvePromotedConnectorId(lookup);
  },
};

/**
 * Returns the lazy main-process Single-Authority Cloud Token Vault handle.
 * Safe to pass into OAuth runtimes before `registerCloudSyncIpc()` completes.
 */
export function getDesktopCloudConnectorTokenAuthority(): CloudConnectorTokenAuthorityV1 {
  return lazyDesktopCloudTokenAuthority;
}
