import { shell } from "electron";

import { GITHUB_APP_INSTALL_URL, connectorSignIn } from "./connector-auth.js";
import { openProviderSignIn } from "./provider-sign-in.js";
import { CONNECTOR_CATALOGUE_V1 } from "./connector-catalogue.js";
import { connectedDeveloperProvidersV1 } from "./connection-sharing.js";
import { getConnectorDirectory } from "./connector-directory.js";
import { summariseConnections } from "./connector-store-state.js";
import { assertMcpSecretEnvNames, describeTarget } from "./mcp-hub.js";
import { assertPublicHttpsUrlSync } from "./mcp-oauth.js";
import { MICROSOFT_IPC } from "./microsoft-ipc.js";
import { authoriseNotion } from "./notion-oauth.js";
import type { MainIpcContext } from "./main-context.js";
import { dropCloudCopy } from "./main-ipc-cloud-sync.js";
import {
  assertConnectionId,
  assertMcpServerRequest,
  developerResourceIdentifier,
  googleConnectorIdentifier,
  isConfigurationInput,
  isEvidenceSearch,
  isEvidenceSourceOpen,
  isRootSelection,
  isSharePointDriveDiscovery,
  isSharePointSiteSearch,
  requireRecord,
} from "./main-ipc-validation.js";

const CONNECTOR_STATUS_PROBE_TIMEOUT_MS = 2_500;
const OFFICIAL_MCP_REGISTRY_URL =
  "https://registry.modelcontextprotocol.io/v0/servers";
const MCP_REGISTRY_TIMEOUT_MS = 5_000;
const MCP_REGISTRY_MAX_RESPONSE_BYTES = 1_048_576;
const MCP_REGISTRY_CACHE_TTL_MS = 5 * 60 * 1_000;
const MCP_REGISTRY_MAX_CACHE_ENTRIES = 24;
const MCP_REGISTRY_MAX_SERVERS = 80;
const MCP_REGISTRY_MAX_QUERY_LENGTH = 120;

export interface McpRegistryServerV1 {
  readonly description: string;
  readonly endpointUrl: string;
  readonly id: string;
  readonly name: string;
  readonly repositoryUrl?: string;
  readonly teyrinConnectorId?: string;
  readonly transport: "http";
  readonly verifiedByTeyrin: boolean;
  readonly version?: string;
  readonly websiteUrl?: string;
}

export interface McpRegistryBrowseResultV1 {
  readonly cached: boolean;
  readonly error?: string;
  readonly fetchedAt: string;
  readonly filteredOutCount: number;
  readonly offlineFallback: boolean;
  readonly servers: readonly McpRegistryServerV1[];
  readonly sourceUrl: string;
}

interface McpRegistryCacheEntry {
  readonly expiresAt: number;
  readonly result: McpRegistryBrowseResultV1;
}

const mcpRegistryCache = new Map<string, McpRegistryCacheEntry>();

function withProbeTimeout<T>(
  probe: () => Promise<T> | T,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  const runPromise = Promise.resolve()
    .then(probe)
    .catch(() => undefined);
  return Promise.race([runPromise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function canonicalEndpointKey(urlString: string): string | undefined {
  try {
    const parsed = assertPublicHttpsUrlSync(urlString, "MCP endpoint URL");
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    const sortedParams = [...parsed.searchParams.entries()]
      .sort(([aKey, aVal], [bKey, bVal]) =>
        aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
      )
      .map(
        ([key, value]) =>
          `${encodeURIComponent(key.toLowerCase())}=${encodeURIComponent(value)}`,
      )
      .join("&");
    const querySuffix = sortedParams ? `?${sortedParams}` : "";
    return `${parsed.origin.toLowerCase()}${cleanPath.toLowerCase()}${querySuffix}`;
  } catch {
    return undefined;
  }
}

function sanitizeRegistryText(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\p{C}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLength
    ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…`
    : cleaned;
}

function sanitizeOptionalHttpsLink(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  try {
    return assertPublicHttpsUrlSync(trimmed, "MCP Registry link").toString();
  } catch {
    return undefined;
  }
}

function isRemoteHttpTransport(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "http" ||
    normalized === "https" ||
    normalized === "sse" ||
    normalized === "streamable-http" ||
    normalized === "streamable_http"
  );
}

function looksLikeUnpinnedCommand(value: string): boolean {
  return /\bnpx\b(?:\s+-y|\s+--yes)?/iu.test(value);
}

function buildVerifiedDirectoryLookup(): ReadonlyMap<
  string,
  { readonly id: string; readonly name: string }
> {
  const map = new Map<string, { readonly id: string; readonly name: string }>();
  for (const entry of getConnectorDirectory()) {
    if (!entry.verifiedByTeyrin || !entry.endpointUrl) continue;
    const key = canonicalEndpointKey(entry.endpointUrl);
    if (key && !map.has(key)) {
      map.set(key, { id: entry.id, name: entry.name });
    }
  }
  return map;
}

function extractRemoteHttpsUrl(serverRecord: Record<string, unknown>): {
  readonly endpointUrl?: string;
} {
  const remotes = serverRecord["remotes"];
  if (!Array.isArray(remotes) || remotes.length === 0) {
    return {};
  }
  for (const rawRemote of remotes) {
    if (
      !rawRemote ||
      typeof rawRemote !== "object" ||
      Array.isArray(rawRemote)
    ) {
      continue;
    }
    const remote = rawRemote as Record<string, unknown>;
    const transportType = remote["type"] ?? remote["transport_type"];
    if (!isRemoteHttpTransport(transportType)) continue;
    const rawUrl = remote["url"];
    if (typeof rawUrl !== "string") continue;
    const trimmedUrl = rawUrl.trim();
    if (!trimmedUrl || trimmedUrl.length > 512) continue;
    if (looksLikeUnpinnedCommand(trimmedUrl)) continue;
    if (/[{}\s]/u.test(trimmedUrl)) continue;
    try {
      const safe = assertPublicHttpsUrlSync(trimmedUrl, "MCP Registry remote");
      return { endpointUrl: safe.toString() };
    } catch {
      continue;
    }
  }
  return {};
}

function parseOfficialMcpRegistryPayload(
  payload: unknown,
  query: string,
): {
  readonly filteredOutCount: number;
  readonly servers: readonly McpRegistryServerV1[];
} {
  const rawList = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === "object" &&
        Array.isArray((payload as Record<string, unknown>)["servers"])
      ? ((payload as Record<string, unknown>)["servers"] as readonly unknown[])
      : [];

  const verifiedLookup = buildVerifiedDirectoryLookup();
  const seenEndpoints = new Set<string>();
  const servers: McpRegistryServerV1[] = [];
  let filteredOutCount = 0;

  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      filteredOutCount += 1;
      continue;
    }
    const wrapper = item as Record<string, unknown>;
    const candidate =
      wrapper["server"] &&
      typeof wrapper["server"] === "object" &&
      !Array.isArray(wrapper["server"])
        ? (wrapper["server"] as Record<string, unknown>)
        : wrapper;

    const { endpointUrl } = extractRemoteHttpsUrl(candidate);
    if (!endpointUrl) {
      filteredOutCount += 1;
      continue;
    }
    const endpointKey = canonicalEndpointKey(endpointUrl);
    if (!endpointKey || seenEndpoints.has(endpointKey)) {
      continue;
    }

    const rawName =
      sanitizeRegistryText(candidate["title"], 80) ??
      sanitizeRegistryText(candidate["name"], 80);
    const rawId =
      sanitizeRegistryText(candidate["id"], 120) ??
      sanitizeRegistryText(candidate["name"], 120) ??
      endpointKey;
    if (!rawName) {
      filteredOutCount += 1;
      continue;
    }

    const description =
      sanitizeRegistryText(candidate["description"], 280) ??
      "Remote HTTPS MCP server listed in the official MCP Registry.";
    const version = sanitizeRegistryText(candidate["version"], 40);
    const websiteUrl = sanitizeOptionalHttpsLink(
      candidate["websiteUrl"] ?? candidate["website_url"],
    );
    const repoObj =
      candidate["repository"] &&
      typeof candidate["repository"] === "object" &&
      !Array.isArray(candidate["repository"])
        ? (candidate["repository"] as Record<string, unknown>)
        : undefined;
    const repositoryUrl = sanitizeOptionalHttpsLink(repoObj?.["url"]);

    const verifiedMatch = verifiedLookup.get(endpointKey);
    seenEndpoints.add(endpointKey);
    servers.push({
      description,
      endpointUrl,
      id: rawId,
      name: rawName,
      ...(repositoryUrl ? { repositoryUrl } : {}),
      ...(verifiedMatch ? { teyrinConnectorId: verifiedMatch.id } : {}),
      transport: "http",
      verifiedByTeyrin: Boolean(verifiedMatch),
      ...(version ? { version } : {}),
      ...(websiteUrl ? { websiteUrl } : {}),
    });
  }

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = normalizedQuery
    ? servers.filter((srv) => {
        const haystack =
          `${srv.name} ${srv.id} ${srv.description} ${srv.endpointUrl}`.toLowerCase();
        return haystack.includes(normalizedQuery);
      })
    : servers;

  filtered.sort((a, b) => {
    if (a.verifiedByTeyrin !== b.verifiedByTeyrin) {
      return a.verifiedByTeyrin ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return {
    filteredOutCount,
    servers: filtered.slice(0, MCP_REGISTRY_MAX_SERVERS),
  };
}

function buildOfflineRegistryFallback(
  query: string,
  errorReason: string,
  staleCached?: McpRegistryBrowseResultV1,
): McpRegistryBrowseResultV1 {
  const fetchedAt = new Date().toISOString();
  if (staleCached) {
    return {
      ...staleCached,
      cached: true,
      error: errorReason,
      offlineFallback: true,
    };
  }
  const normalizedQuery = query.trim().toLowerCase();
  const curatedRemoteServers: McpRegistryServerV1[] = [];
  for (const entry of getConnectorDirectory()) {
    if (!entry.verifiedByTeyrin || !entry.endpointUrl) continue;
    if (
      entry.kind !== "mcp_remote_oauth" &&
      entry.kind !== "mcp_remote_token"
    ) {
      continue;
    }
    if (normalizedQuery) {
      const haystack =
        `${entry.name} ${entry.id} ${entry.tagline} ${entry.description} ${entry.endpointUrl}`.toLowerCase();
      if (!haystack.includes(normalizedQuery)) continue;
    }
    curatedRemoteServers.push({
      description: entry.description,
      endpointUrl: entry.endpointUrl,
      id: `teyrin/${entry.id}`,
      name: entry.name,
      teyrinConnectorId: entry.id,
      transport: "http",
      verifiedByTeyrin: true,
      websiteUrl: entry.docsUrl,
    });
  }
  return {
    cached: false,
    error: errorReason,
    fetchedAt,
    filteredOutCount: 0,
    offlineFallback: true,
    servers: curatedRemoteServers,
    sourceUrl: OFFICIAL_MCP_REGISTRY_URL,
  };
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new Error("MCP Registry response exceeded size limit.");
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("MCP Registry response exceeded size limit.");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("MCP Registry response exceeded size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function parseBrowseRegistryInput(input: unknown): {
  readonly forceRefresh: boolean;
  readonly query: string;
} {
  if (input === undefined || input === null) {
    return { forceRefresh: false, query: "" };
  }
  if (typeof input === "string") {
    const cleaned = sanitizeRegistryText(input, MCP_REGISTRY_MAX_QUERY_LENGTH);
    return { forceRefresh: false, query: cleaned ?? "" };
  }
  const record = requireRecord(input);
  const allowedKeys = new Set(["forceRefresh", "query"]);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new TypeError("MCP Registry browse request has unexpected keys.");
    }
  }
  const rawQuery = record["query"];
  if (rawQuery !== undefined && typeof rawQuery !== "string") {
    throw new TypeError("MCP Registry search query must be a string.");
  }
  const rawForce = record["forceRefresh"];
  if (rawForce !== undefined && typeof rawForce !== "boolean") {
    throw new TypeError("MCP Registry forceRefresh flag must be a boolean.");
  }
  return {
    forceRefresh: rawForce === true,
    query:
      typeof rawQuery === "string"
        ? (sanitizeRegistryText(rawQuery, MCP_REGISTRY_MAX_QUERY_LENGTH) ?? "")
        : "",
  };
}

async function browseOfficialMcpRegistry(
  input: unknown,
): Promise<McpRegistryBrowseResultV1> {
  const { forceRefresh, query } = parseBrowseRegistryInput(input);
  const cacheKey = query.toLowerCase();
  const now = Date.now();
  const existing = mcpRegistryCache.get(cacheKey);
  if (!forceRefresh && existing && existing.expiresAt > now) {
    return { ...existing.result, cached: true };
  }

  const requestUrl = assertPublicHttpsUrlSync(
    OFFICIAL_MCP_REGISTRY_URL,
    "Official MCP Registry URL",
  );
  requestUrl.searchParams.set("limit", "100");
  if (query) {
    requestUrl.searchParams.set("search", query);
  }

  try {
    const response = await fetch(requestUrl.toString(), {
      headers: {
        Accept: "application/json",
        "User-Agent": "Teyrin-Desktop/1.0",
      },
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(MCP_REGISTRY_TIMEOUT_MS),
    });
    if (!response.ok) {
      return buildOfflineRegistryFallback(
        query,
        `Could not reach the official MCP Registry (HTTP ${response.status}). Showing Teyrin's verified remote connectors instead.`,
        existing?.result,
      );
    }
    const rawText = await readBoundedResponseText(
      response,
      MCP_REGISTRY_MAX_RESPONSE_BYTES,
    );
    const parsedJson: unknown = JSON.parse(rawText);
    const { filteredOutCount, servers } = parseOfficialMcpRegistryPayload(
      parsedJson,
      query,
    );
    const result: McpRegistryBrowseResultV1 = {
      cached: false,
      fetchedAt: new Date().toISOString(),
      filteredOutCount,
      offlineFallback: false,
      servers,
      sourceUrl: OFFICIAL_MCP_REGISTRY_URL,
    };
    if (mcpRegistryCache.size >= MCP_REGISTRY_MAX_CACHE_ENTRIES) {
      const oldestKey = mcpRegistryCache.keys().next().value;
      if (oldestKey !== undefined) mcpRegistryCache.delete(oldestKey);
    }
    mcpRegistryCache.set(cacheKey, {
      expiresAt: now + MCP_REGISTRY_CACHE_TTL_MS,
      result,
    });
    return result;
  } catch {
    return buildOfflineRegistryFallback(
      query,
      "Could not reach the official MCP Registry right now. Showing Teyrin's verified remote connectors instead.",
      existing?.result,
    );
  }
}

export function registerMicrosoftIpc(ctx: MainIpcContext): void {
  const { requireMicrosoftRuntime, requireNativeConfirmation, secureHandle } =
    ctx;

  secureHandle(MICROSOFT_IPC.getState, "microsoft.read", () =>
    requireMicrosoftRuntime().getState(),
  );
  secureHandle(MICROSOFT_IPC.oauthStatus, "microsoft.read", () =>
    requireMicrosoftRuntime().oauthStatus(),
  );
  secureHandle(
    MICROSOFT_IPC.saveOAuthConfig,
    "microsoft.configure",
    (input: unknown) => {
      if (!isConfigurationInput(input))
        throw new TypeError("Microsoft OAuth configuration is invalid.");
      return requireMicrosoftRuntime().saveOAuthConfig(input);
    },
  );
  secureHandle(MICROSOFT_IPC.clearOAuthConfig, "microsoft.configure", () =>
    requireMicrosoftRuntime().clearOAuthConfig(),
  );
  secureHandle(
    MICROSOFT_IPC.configure,
    "microsoft.configure",
    (input: unknown) => {
      if (!isConfigurationInput(input))
        throw new TypeError("Microsoft configuration is invalid.");
      return requireMicrosoftRuntime().configure(input);
    },
  );
  secureHandle(MICROSOFT_IPC.connect, "microsoft.configure", () =>
    requireMicrosoftRuntime().connect(),
  );
  secureHandle(
    MICROSOFT_IPC.enableSharePoint,
    "microsoft.configure",
    async (connectionId: unknown) => {
      assertConnectionId(connectionId);
      return requireMicrosoftRuntime().enableSharePoint(connectionId);
    },
  );
  secureHandle(
    MICROSOFT_IPC.disconnect,
    "microsoft.configure",
    async (connectionId: unknown) => {
      if (typeof connectionId !== "string") {
        throw new TypeError("Microsoft connection identifier is invalid.");
      }
      await requireNativeConfirmation(
        "Disconnect Microsoft",
        "Disconnect this Microsoft account and revoke Teyrin's local session?",
      );
      const state = await requireMicrosoftRuntime().disconnect(connectionId);
      if (state.connections.length === 0) await dropCloudCopy("microsoft_365");
      return state;
    },
  );
  secureHandle(
    MICROSOFT_IPC.getEvidence,
    "microsoft.read",
    (connectionId: unknown) => {
      assertConnectionId(connectionId);
      return requireMicrosoftRuntime().getEvidence(connectionId);
    },
  );
  secureHandle(
    MICROSOFT_IPC.refreshEvidenceRoots,
    "microsoft.read",
    (connectionId: unknown) => {
      assertConnectionId(connectionId);
      return requireMicrosoftRuntime().refreshEvidenceRoots(connectionId);
    },
  );
  secureHandle(
    MICROSOFT_IPC.selectEvidenceRoot,
    "microsoft.configure",
    async (input: unknown) => {
      if (!isRootSelection(input)) {
        throw new TypeError("Microsoft source selection is invalid.");
      }
      await requireNativeConfirmation(
        input.selected ? "Allow Microsoft source" : "Remove Microsoft source",
        `${input.selected ? "Allow" : "Remove"} source ${input.providerObjectId} for this workspace?`,
      );
      return requireMicrosoftRuntime().selectEvidenceRoot(input);
    },
  );
  secureHandle(
    MICROSOFT_IPC.syncEvidence,
    "microsoft.read",
    async (connectionId: unknown) => {
      assertConnectionId(connectionId);
      await requireNativeConfirmation(
        "Refresh Microsoft evidence",
        "Allow Teyrin to read changes from the Microsoft sources selected for this workspace?",
      );
      return requireMicrosoftRuntime().syncEvidence(connectionId);
    },
  );
  secureHandle(
    MICROSOFT_IPC.searchEvidence,
    "microsoft.read",
    async (input: unknown) => {
      if (!isEvidenceSearch(input)) {
        throw new TypeError("Microsoft evidence search is invalid.");
      }
      await requireNativeConfirmation(
        "Search Microsoft evidence",
        "Allow this search to read the Microsoft sources selected for this workspace?",
      );
      return requireMicrosoftRuntime().searchEvidence(input);
    },
  );
  secureHandle(
    MICROSOFT_IPC.searchSharePointSites,
    "microsoft.read",
    (input: unknown) => {
      if (!isSharePointSiteSearch(input)) {
        throw new TypeError("Microsoft SharePoint site search is invalid.");
      }
      return requireMicrosoftRuntime().searchSharePointSites(input);
    },
  );
  secureHandle(
    MICROSOFT_IPC.discoverSharePointDrives,
    "microsoft.read",
    (input: unknown) => {
      if (!isSharePointDriveDiscovery(input)) {
        throw new TypeError("Microsoft SharePoint drive discovery is invalid.");
      }
      return requireMicrosoftRuntime().discoverSharePointDrives(input);
    },
  );
  secureHandle(
    MICROSOFT_IPC.openEvidenceSource,
    "microsoft.read",
    (input: unknown) => {
      if (!isEvidenceSourceOpen(input)) {
        throw new TypeError(
          "Microsoft evidence source open request is invalid.",
        );
      }
      return requireMicrosoftRuntime().openEvidenceSource(input);
    },
  );
}

/**
 * The connector store catalogue. Presentation only: it names what each
 * connector can read and cannot do, and grants nothing. Held to workspace.read
 * because it discloses which services this build can reach.
 */
export function registerConnectorCatalogueIpc(ctx: MainIpcContext): void {
  const {
    getDeveloperRuntime,
    getFounderRuntime,
    getGoogleRuntime,
    getMicrosoftRuntime,
    requireFounderRuntime,
    secureHandle,
  } = ctx;

  secureHandle(
    "teyrin:connectors:catalogue",
    "workspace.read",
    () => CONNECTOR_CATALOGUE_V1,
  );
  secureHandle("teyrin:connectors:claude-cli-mcp", "action.read", () =>
    requireFounderRuntime().getClaudeCliMcpConnectorsState(),
  );
  secureHandle(
    "teyrin:connectors:set-claude-cli-mcp",
    "preferences.write",
    (input: unknown) => {
      const enabled =
        typeof input === "boolean"
          ? input
          : (() => {
              const record = requireRecord(input);
              const keys = Object.keys(record);
              if (
                keys.length !== 1 ||
                keys[0] !== "enabled" ||
                typeof record["enabled"] !== "boolean"
              ) {
                throw new TypeError(
                  "Claude CLI MCP opt-in setting must be a boolean.",
                );
              }
              return record["enabled"];
            })();
      return requireFounderRuntime().setClaudeCliMcpConnectorsEnabled(enabled);
    },
  );
  secureHandle("teyrin:connectors:directory", "workspace.read", async () => {
    const connectedProviders = new Set<string>();
    const developerRuntime = getDeveloperRuntime();
    const googleRuntime = getGoogleRuntime();
    const microsoftRuntime = getMicrosoftRuntime();
    const founderRuntime = getFounderRuntime();

    const [devStateResult, googleStoreResult, msStateResult, mcpListResult] =
      await Promise.allSettled([
        developerRuntime
          ? withProbeTimeout(
              () => developerRuntime.getState(),
              CONNECTOR_STATUS_PROBE_TIMEOUT_MS,
            )
          : Promise.resolve(undefined),
        googleRuntime
          ? withProbeTimeout(
              () => googleRuntime.connectorStoreState(),
              CONNECTOR_STATUS_PROBE_TIMEOUT_MS,
            )
          : Promise.resolve(undefined),
        microsoftRuntime
          ? withProbeTimeout(
              () => microsoftRuntime.getState(),
              CONNECTOR_STATUS_PROBE_TIMEOUT_MS,
            )
          : Promise.resolve(undefined),
        founderRuntime
          ? withProbeTimeout(
              () => founderRuntime.listMcpServers(),
              CONNECTOR_STATUS_PROBE_TIMEOUT_MS,
            )
          : Promise.resolve(undefined),
      ]);

    const devState =
      devStateResult.status === "fulfilled" ? devStateResult.value : undefined;
    const googleStore =
      googleStoreResult.status === "fulfilled"
        ? googleStoreResult.value
        : undefined;
    const msState =
      msStateResult.status === "fulfilled" ? msStateResult.value : undefined;
    const mcpServers =
      mcpListResult.status === "fulfilled" ? (mcpListResult.value ?? []) : [];

    try {
      const summaries = summariseConnections({
        ...(developerRuntime
          ? {
              developer: developerRuntime.connectorStoreState(),
              ...(devState ? { github: devState.github } : {}),
            }
          : {}),
        ...(googleStore ? { google: googleStore } : {}),
      });
      for (const summary of summaries) {
        if (summary.lifecycle !== "revoked") {
          connectedProviders.add(summary.provider);
        }
      }
    } catch {
      // Built-in connection summary failure should not hide the directory.
    }
    if (msState && msState.connections.length > 0) {
      connectedProviders.add("microsoft");
    }
    const enabledMcpServers = mcpServers.filter((server) => server.enabled);
    return getConnectorDirectory().map((entry) => {
      const kind = entry.kind === "native" ? ("builtin" as const) : entry.kind;
      const entryNameLower = entry.name.trim().toLowerCase();
      const entryIdLower = entry.id.toLowerCase();
      const entryUrlLower = entry.endpointUrl?.trim().toLowerCase();
      const mcpConnected =
        entry.kind !== "native" &&
        enabledMcpServers.some((server) => {
          const serverName = server.name.trim().toLowerCase();
          const serverTarget = server.target.trim().toLowerCase();
          return (
            serverName === entryNameLower ||
            serverName === entryIdLower ||
            (entryUrlLower !== undefined && serverTarget === entryUrlLower)
          );
        });
      return {
        ...entry,
        connected: connectedProviders.has(entry.id) || mcpConnected,
        kind,
      };
    });
  });
}

/**
 * Model catalogue channels. Every one is gated on provider.configure: the
 * Models screen is provider configuration, and reading the catalogue exposes
 * which routes this account can reach.
 */
export function registerModelCatalogueIpc(ctx: MainIpcContext): void {
  const { openSecureKeyEntry, requireFounderRuntime, secureHandle } = ctx;

  secureHandle("teyrin:models:catalogue", "provider.configure", () =>
    requireFounderRuntime().modelCatalogue(),
  );
  secureHandle(
    "teyrin:provider:check-openrouter-key",
    "provider.configure",
    () => requireFounderRuntime().checkOpenRouterKeyStatus(),
  );
  secureHandle("teyrin:models:scorecard", "provider.configure", () =>
    requireFounderRuntime().getModelScorecard(),
  );
  secureHandle(
    "teyrin:models:scorecard:record-comparison",
    "provider.configure",
    (input: unknown) =>
      requireFounderRuntime().recordModelComparisonPreference(input),
  );
  secureHandle("teyrin:models:reset-scorecard", "provider.configure", () => {
    requireFounderRuntime().resetModelScorecard();
  });
  secureHandle(
    "teyrin:models:confidential-access:get",
    "provider.configure",
    () => requireFounderRuntime().getConfidentialCloudAccessState(),
  );
  secureHandle(
    "teyrin:models:confidential-access:set",
    "provider.configure",
    (input: unknown) =>
      requireFounderRuntime().setConfidentialCloudAccess(input),
  );
  secureHandle(
    "teyrin:models:local-clis:detect",
    "provider.configure",
    (input?: unknown) => {
      const refresh =
        typeof input === "boolean"
          ? input
          : typeof input === "object" &&
            input !== null &&
            !Array.isArray(input) &&
            (input as Record<string, unknown>)["refresh"] === true;
      return requireFounderRuntime().listLocalClis(refresh);
    },
  );
  secureHandle(
    "teyrin:models:local-models:discover",
    "provider.configure",
    (input?: unknown) => {
      const refresh =
        typeof input === "boolean"
          ? input
          : typeof input === "object" &&
            input !== null &&
            !Array.isArray(input) &&
            (input as Record<string, unknown>)["refresh"] === true;
      return requireFounderRuntime().discoverLocalModels(refresh);
    },
  );
  secureHandle(
    "teyrin:models:local-clis:set-default-model",
    "provider.configure",
    (input: unknown) => requireFounderRuntime().setLocalCliDefaultModel(input),
  );
  secureHandle(
    "teyrin:models:auto-routing-mode:set",
    "preferences.write",
    (input: unknown) => requireFounderRuntime().setAutoRoutingMode(input),
  );
  secureHandle(
    "teyrin:models:routing-preset:set",
    "preferences.write",
    (input: unknown) => requireFounderRuntime().setRoutingPreset(input),
  );
  secureHandle("teyrin:models:routing-config:get", "provider.configure", () =>
    requireFounderRuntime().getRoutingConfig(),
  );
  secureHandle(
    "teyrin:models:routing-config:set",
    "preferences.write",
    (input: unknown) => requireFounderRuntime().setRoutingConfig(input),
  );
  secureHandle("teyrin:models:qualification:list", "provider.configure", () =>
    requireFounderRuntime().listQualificationRecords(),
  );
  secureHandle(
    "teyrin:models:qualification:rollback",
    "preferences.write",
    (input: unknown) => requireFounderRuntime().rollbackQualification(input),
  );
  secureHandle("teyrin:models:refresh", "provider.configure", () =>
    requireFounderRuntime().refreshModelCatalogue(),
  );
  secureHandle(
    "teyrin:models:refresh-provider",
    "provider.configure",
    (input?: unknown) => {
      if (input === undefined || input === null) {
        return requireFounderRuntime().refreshProviderModels(undefined);
      }
      if (typeof input === "string") {
        return requireFounderRuntime().refreshProviderModels(input);
      }
      const record = requireRecord(input);
      return requireFounderRuntime().refreshProviderModels(
        record["providerId"],
      );
    },
  );
  secureHandle(
    "teyrin:models:set-provider-default",
    "provider.configure",
    (input: unknown) =>
      requireFounderRuntime().setProviderDefaultModel(requireRecord(input)),
  );
  secureHandle(
    "teyrin:models:search",
    "provider.configure",
    (filters: unknown) => requireFounderRuntime().searchModelCatalogue(filters),
  );
  secureHandle(
    "teyrin:models:catalogue-search-page",
    "provider.configure",
    (filters: unknown) =>
      requireFounderRuntime().searchModelCataloguePage(filters),
  );
  secureHandle("teyrin:models:select", "provider.configure", (input: unknown) =>
    requireFounderRuntime().selectModels(input),
  );
  secureHandle(
    "teyrin:models:set-openrouter-exclusions",
    "provider.configure",
    (input: unknown) => requireFounderRuntime().setOpenRouterExclusions(input),
  );
  secureHandle(
    "teyrin:models:set-provider-exclusions",
    "provider.configure",
    (input: unknown) => requireFounderRuntime().setProviderExclusions(input),
  );
  secureHandle("teyrin:models:eval-policy:get", "provider.configure", () =>
    requireFounderRuntime().getAutonomousEvalPolicy(),
  );
  secureHandle(
    "teyrin:models:eval-policy:set",
    "preferences.write",
    (input: unknown) => requireFounderRuntime().setAutonomousEvalPolicy(input),
  );
  secureHandle(
    "teyrin:models:run-autonomous-eval",
    "provider.configure",
    (input?: unknown) =>
      requireFounderRuntime().runAutonomousModelEvaluation(input),
  );
  secureHandle("teyrin:models:optimize-roles", "preferences.write", () =>
    requireFounderRuntime().optimizeOrchestrationRoles(),
  );
  secureHandle("teyrin:models:external-priors:get", "provider.configure", () =>
    requireFounderRuntime().getExternalRoutingPriorsStatus(),
  );
  secureHandle(
    "teyrin:models:external-priors:set-enabled",
    "preferences.write",
    (input: unknown) =>
      requireFounderRuntime().setExternalRoutingPriorsEnabled(input),
  );
  secureHandle(
    "teyrin:models:external-priors:refresh",
    "provider.configure",
    () => requireFounderRuntime().refreshExternalRoutingPriors(),
  );
  secureHandle(
    "teyrin:models:external-priors:set-aa-key",
    "provider.configure",
    (input: unknown) => {
      // The main window may only remove the key. Adding or replacing it goes
      // through the isolated key-entry window, so the key never enters the
      // renderer.
      const record = input === undefined ? {} : requireRecord(input);
      if (record["apiKey"] === null) {
        return requireFounderRuntime().setArtificialAnalysisApiKey(null);
      }
      if (record["apiKey"] !== undefined) {
        throw new TypeError(
          "Enter the Artificial Analysis key in Teyrin's secure key window.",
        );
      }
      return openSecureKeyEntry(
        { label: "Artificial Analysis", target: "artificial_analysis" },
        (apiKey) => requireFounderRuntime().setArtificialAnalysisApiKey(apiKey),
      );
    },
  );
  secureHandle("teyrin:onboarding:get-state", "provider.configure", () =>
    requireFounderRuntime().getOnboardingState(false),
  );
  secureHandle("teyrin:onboarding:refresh", "provider.configure", () =>
    requireFounderRuntime().getOnboardingState(true),
  );
  secureHandle(
    "teyrin:onboarding:sign-in",
    "provider.configure",
    async (providerId: unknown) => {
      await openProviderSignIn(providerId);
      requireFounderRuntime().approveProvider(providerId);
    },
  );
  secureHandle(
    "teyrin:onboarding:complete",
    "provider.configure",
    (input: unknown) => requireFounderRuntime().completeOnboarding(input),
  );
}

export function registerDeveloperIpc(ctx: MainIpcContext): void {
  const {
    getPrimaryWindow,
    openSecureKeyEntry,
    requireDeveloperRuntime,
    requireNativeConfirmation,
    secureHandle,
  } = ctx;

  secureHandle("teyrin:developer:get-state", "developer.read", () =>
    requireDeveloperRuntime().getState(),
  );
  secureHandle("teyrin:developer:refresh-state", "developer.read", () =>
    requireDeveloperRuntime().refreshConnections(),
  );
  // How a connector signs in, so the store can offer browser sign-in where it
  // is available and say plainly where it is not.
  // Whether a connection that claims to be connected can actually be used.
  // Without this the store showed Connected for a credential the workspace
  // could not read, and offered nothing to do about it.
  secureHandle("teyrin:developer:connection-health", "developer.read", () => ({
    github: requireDeveloperRuntime().githubRepositoryRecovery() ?? null,
  }));
  secureHandle("teyrin:developer:copy-github-diagnosis", "developer.read", () =>
    requireDeveloperRuntime().copyGitHubDiagnosis(),
  );
  secureHandle(
    "teyrin:developer:reset-github-connection",
    "developer.configure",
    async () => {
      await requireNativeConfirmation(
        "Reset broken GitHub connection",
        "Reset GitHub only because Teyrin cannot prove which account this connection belongs to? Active broken authority and stored GitHub credentials will be revoked. Historical evidence and audit records will remain.",
      );
      const state = await requireDeveloperRuntime().resetGitHubConnection();
      await dropCloudCopy("github");
      return state;
    },
  );
  secureHandle("teyrin:developer:sign-in-methods", "developer.read", () =>
    Object.fromEntries(
      (
        [
          "cloudflare",
          "github",
          "google",
          "microsoft",
          "notion",
          "sentry",
          "supabase",
        ] as const
      ).map((provider) => [provider, connectorSignIn(provider)]),
    ),
  );
  secureHandle(
    "teyrin:developer:connect-github-browser",
    "developer.configure",
    async () => {
      const method = connectorSignIn("github");
      if (method.kind !== "device") {
        throw new TypeError(
          method.kind === "token"
            ? method.reason
            : "GitHub browser sign-in is unavailable.",
        );
      }
      await requireNativeConfirmation(
        "Sign in to GitHub",
        "Open your browser to sign in to GitHub and authorise Teyrin to read the repositories you choose? Teyrin cannot push, merge, comment or dispatch workflows.",
      );
      return requireDeveloperRuntime().connectGitHubWithBrowser({
        clientId: method.clientId,
        onCode: (code) => {
          void shell.openExternal(code.verificationUri).catch(() => undefined);
          getPrimaryWindow()?.webContents.send(
            "teyrin:developer:device-code",
            code,
          );
        },
        // Signing in and choosing what may be read are two steps on GitHub's
        // side. Someone installing Teyrin for the first time has done neither,
        // so the second one is opened for them rather than left to be found.
        onInstallationRequired: () => {
          void shell
            .openExternal(GITHUB_APP_INSTALL_URL)
            .catch(() => undefined);
          getPrimaryWindow()?.webContents.send(
            "teyrin:developer:install-required",
            {
              url: GITHUB_APP_INSTALL_URL,
            },
          );
        },
      });
    },
  );
  secureHandle(
    "teyrin:developer:manage-github-installation",
    "developer.configure",
    async () => {
      await requireNativeConfirmation(
        "Manage GitHub repository access",
        "Open GitHub to choose which repositories Teyrin may read? This does not approve any repository for the current workspace until you select it in Teyrin.",
      );
      await shell.openExternal(GITHUB_APP_INSTALL_URL);
      return { opened: true } as const;
    },
  );
  secureHandle("teyrin:developer:connect-github", "developer.configure", () =>
    openSecureKeyEntry(
      { label: "GitHub fine-grained personal access token", target: "github" },
      (accessToken) => requireDeveloperRuntime().connectGitHub(accessToken),
    ),
  );
  secureHandle(
    "teyrin:developer:grant-github-repository",
    "developer.configure",
    async (input: unknown) => {
      await requireNativeConfirmation(
        "Allow GitHub repository",
        "Allow this workspace to read the selected repository, commit tree, pull request metadata and checks? Teyrin cannot push, merge, comment or dispatch workflows.",
      );
      return requireDeveloperRuntime().grantGitHubRepository(input);
    },
  );
  secureHandle(
    "teyrin:developer:connect-supabase",
    "developer.configure",
    (input: unknown) => {
      const projectRef = developerResourceIdentifier(
        input,
        "projectRef",
        "Supabase project reference",
      );
      return openSecureKeyEntry(
        {
          label: "Supabase personal access token",
          resource: { identifier: projectRef, label: "Supabase project" },
          target: "supabase",
        },
        (accessToken) =>
          requireDeveloperRuntime().connectSupabase(accessToken, {
            projectRef,
          }),
      );
    },
  );
  secureHandle(
    "teyrin:developer:connect-cloudflare",
    "developer.configure",
    (input: unknown) => {
      const accountId = developerResourceIdentifier(
        input,
        "accountId",
        "Cloudflare account identifier",
      );
      return openSecureKeyEntry(
        {
          label: "Cloudflare read-only API token",
          resource: { identifier: accountId, label: "Cloudflare account" },
          target: "cloudflare",
        },
        (apiToken) =>
          requireDeveloperRuntime().connectCloudflare(apiToken, { accountId }),
      );
    },
  );
  secureHandle(
    "teyrin:developer:connect-sentry",
    "developer.configure",
    async (input: unknown) => {
      const organisation = developerResourceIdentifier(
        input,
        "organisationSlug",
        "Sentry organisation",
      );
      const project = developerResourceIdentifier(
        input,
        "projectSlug",
        "Sentry project",
      );
      await requireNativeConfirmation(
        "Allow Sentry project",
        "Allow this workspace to read issues, releases and a bounded sample of redacted events for the selected project? Teyrin cannot run autofix, change issues or open pull requests.",
      );
      return openSecureKeyEntry(
        {
          label: "Sentry internal integration token",
          resource: {
            identifier: `${organisation}/${project}`,
            label: "Sentry project",
          },
          target: "sentry",
        },
        (accessToken) =>
          requireDeveloperRuntime().connectSentry(accessToken, input),
      );
    },
  );
  secureHandle(
    "teyrin:developer:connect-notion",
    "developer.configure",
    async (input: unknown) => {
      await requireNativeConfirmation(
        "Allow Notion pages",
        "Open your browser to authorise Notion, then allow this workspace to read the pages under the root you select? Teyrin cannot create, update, move or comment on anything in Notion.",
      );
      return requireDeveloperRuntime().connectNotion(
        () =>
          authoriseNotion({
            openExternal: async (url) => {
              await shell.openExternal(url);
            },
          }),
        input,
      );
    },
  );
  secureHandle("teyrin:developer:sync", "developer.read", (input: unknown) =>
    requireDeveloperRuntime().sync(input),
  );
  secureHandle(
    "teyrin:developer:disconnect",
    "developer.configure",
    async (input: unknown) => {
      await requireNativeConfirmation(
        "Disconnect connector",
        "Disconnect this connector and remove its saved credentials and repository access grants? You can reconnect at any time.",
      );
      const runtime = requireDeveloperRuntime();
      const before = connectedDeveloperProvidersV1(runtime);
      const state = await runtime.disconnect(input);
      const after = connectedDeveloperProvidersV1(runtime);
      for (const provider of before) {
        if (!after.has(provider)) await dropCloudCopy(provider);
      }
      return state;
    },
  );
}

export function registerGoogleIpc(ctx: MainIpcContext): void {
  const {
    desktopSession,
    getDeveloperRuntime,
    getGoogleRuntime,
    openSecureKeyEntry,
    requireGoogleRuntime,
    requireNativeConfirmation,
    secureHandle,
    trackWorkspaceOperation,
  } = ctx;

  // One record per connected account, across providers.
  secureHandle("teyrin:connections:list", "developer.read", async () => {
    const developer = getDeveloperRuntime();
    const google = getGoogleRuntime();
    const [devStateResult, googleStoreResult] = await Promise.allSettled([
      developer
        ? withProbeTimeout(
            () => developer.getState(),
            CONNECTOR_STATUS_PROBE_TIMEOUT_MS,
          )
        : Promise.resolve(undefined),
      google
        ? withProbeTimeout(
            () => google.connectorStoreState(),
            CONNECTOR_STATUS_PROBE_TIMEOUT_MS,
          )
        : Promise.resolve(undefined),
    ]);
    const devState =
      devStateResult.status === "fulfilled" ? devStateResult.value : undefined;
    const googleStore =
      googleStoreResult.status === "fulfilled"
        ? googleStoreResult.value
        : undefined;
    return summariseConnections({
      ...(developer
        ? {
            developer: developer.connectorStoreState(),
            ...(devState ? { github: devState.github } : {}),
          }
        : {}),
      ...(googleStore ? { google: googleStore } : {}),
    });
  });
  secureHandle("teyrin:google:get-state", "developer.read", () =>
    requireGoogleRuntime().getState(),
  );
  secureHandle("teyrin:google:refresh", "developer.read", () =>
    requireGoogleRuntime().getState(),
  );
  secureHandle("teyrin:google:oauth-status", "developer.read", () =>
    requireGoogleRuntime().oauthConfigStatus(),
  );
  secureHandle(
    "teyrin:google:configure-oauth",
    "developer.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      const allowedKeys = new Set(["clientId", "enterSecret"]);
      for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
          throw new TypeError(
            "Google OAuth configuration has unexpected keys.",
          );
        }
      }
      const rawClientId = record["clientId"];
      if (
        typeof rawClientId !== "string" ||
        !rawClientId.trim() ||
        rawClientId.trim().length > 512 ||
        /[\s\p{C}]/u.test(rawClientId.trim())
      ) {
        throw new TypeError("Google OAuth Client ID is invalid.");
      }
      const clientId = rawClientId.trim();
      if (record["enterSecret"] !== true) {
        return requireGoogleRuntime().configureOAuthClient(clientId, undefined);
      }
      // The Client Secret is typed in the isolated key-entry window, never in
      // the main window.
      return openSecureKeyEntry(
        {
          label: "Google OAuth Client Secret",
          resource: { identifier: clientId, label: "Client ID" },
          target: "google_oauth",
        },
        (rawClientSecret) => {
          const clientSecret = rawClientSecret.trim();
          if (
            clientSecret.length > 512 ||
            /[\r\n\0\p{C}]/u.test(clientSecret)
          ) {
            throw new TypeError("Google OAuth Client Secret is invalid.");
          }
          return requireGoogleRuntime().configureOAuthClient(
            clientId,
            clientSecret,
          );
        },
      );
    },
  );
  secureHandle("teyrin:google:connect", "developer.configure", async () => {
    const operation = (async () => {
      const initiatingSession = desktopSession.require("developer.configure");
      const googleMod = await import("@teyrin/google-connector");
      const requestedScopes = [
        ...Object.values(googleMod.GOOGLE_SCOPES),
        ...Object.values(googleMod.GOOGLE_WRITE_SCOPES),
      ].flatMap((value) => value.split(/\s+/u).filter(Boolean));
      await requireNativeConfirmation(
        "Sign in to Google Workspace",
        googleMod.describeRequestedGoogleScopes([...new Set(requestedScopes)]),
      );
      desktopSession.requireSameSession(
        initiatingSession.sessionId,
        "developer.configure",
      );
      const result = await requireGoogleRuntime().connect();
      desktopSession.requireSameSession(
        initiatingSession.sessionId,
        "developer.configure",
      );
      return result;
    })();
    return trackWorkspaceOperation(operation);
  });
  secureHandle(
    "teyrin:google:discover",
    "developer.configure",
    (input: unknown) =>
      requireGoogleRuntime().discoverResources(
        googleConnectorIdentifier(input, "connectionId", "Google connection"),
      ),
  );
  secureHandle(
    "teyrin:google:grant",
    "developer.configure",
    async (input: unknown) => {
      const operation = (async () => {
        const connectionId = googleConnectorIdentifier(
          input,
          "connectionId",
          "Google connection",
        );
        const resourceOptionId = googleConnectorIdentifier(
          input,
          "resourceOptionId",
          "Google resource option",
        );
        const initiatingSession = desktopSession.require("developer.configure");
        const runtime = requireGoogleRuntime();
        const label = runtime.resourceLabel(resourceOptionId);
        await requireNativeConfirmation(
          "Allow Google resource",
          `Allow this workspace to read and index ${label}? Teyrin cannot edit files, send mail or change calendar events.`,
        );
        desktopSession.requireSameSession(
          initiatingSession.sessionId,
          "developer.configure",
        );
        return runtime.grantResource({ connectionId, resourceOptionId });
      })();
      return trackWorkspaceOperation(operation);
    },
  );
  secureHandle("teyrin:google:sync", "developer.read", (input: unknown) =>
    trackWorkspaceOperation(
      requireGoogleRuntime().sync({
        connectionId: googleConnectorIdentifier(
          input,
          "connectionId",
          "Google connection",
        ),
        grantId: googleConnectorIdentifier(input, "grantId", "Google grant"),
      }),
    ),
  );
  secureHandle(
    "teyrin:google:disconnect",
    "developer.configure",
    async (input: unknown) => {
      const connectionId = googleConnectorIdentifier(
        input,
        "connectionId",
        "Google connection",
      );
      await requireNativeConfirmation(
        "Disconnect Google Workspace",
        "Remove Teyrin's encrypted Google credential and stop Google sync for every workspace under this profile? Existing encrypted evidence remains subject to local retention.",
      );
      return requireGoogleRuntime().disconnect(connectionId);
    },
  );
}

export function registerMcpAndPersonalConnectorsIpc(ctx: MainIpcContext): void {
  const {
    openSecureKeyEntry,
    requireFounderRuntime,
    requireNativeConfirmation,
    secureHandle,
  } = ctx;

  secureHandle("teyrin:mcp:list", "preferences.write", () =>
    requireFounderRuntime().listMcpServers(),
  );
  secureHandle("teyrin:mcp:browse-registry", "action.read", (input?: unknown) =>
    browseOfficialMcpRegistry(input),
  );
  secureHandle(
    "teyrin:mcp:add",
    "preferences.write",
    async (input: unknown) => {
      const server = assertMcpServerRequest(input);
      if (server.headers && Object.keys(server.headers).length > 0) {
        throw new TypeError(
          "Enter MCP access tokens in Teyrin's secure key window.",
        );
      }
      if (server.env && Object.keys(server.env).length > 0) {
        throw new TypeError(
          "Enter MCP environment variable values in Teyrin's secure key window.",
        );
      }
      // Adding a server runs the owner's command or reaches their URL from
      // now on, so main shows exactly that and asks before saving it.
      await requireNativeConfirmation(
        "Add MCP server",
        [
          `Name: ${server.name}`,
          server.transport === "stdio"
            ? `Runs on this computer: ${describeTarget(server)}`
            : `Connects to: ${describeTarget(server)}`,
          ...(server.env
            ? [`Environment variables: ${Object.keys(server.env).join(", ")}`]
            : []),
          ...(server.headers
            ? [`Headers: ${Object.keys(server.headers).join(", ")}`]
            : []),
          "",
          "Its tools will be offered in chat, and Teyrin will ask you before each one runs.",
        ].join("\n"),
      );
      return requireFounderRuntime().addMcpServer(server);
    },
  );
  secureHandle(
    "teyrin:mcp:add-with-token",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      for (const key of Object.keys(record)) {
        if (!["headerName", "name", "url"].includes(key)) {
          throw new TypeError(
            "MCP token connection request has unexpected keys.",
          );
        }
      }
      const server = assertMcpServerRequest({
        name: record["name"],
        transport: "http",
        url: record["url"],
      });
      const rawHeader = record["headerName"];
      const headerName =
        typeof rawHeader === "string" && rawHeader.trim().length > 0
          ? rawHeader.trim()
          : "Authorization";
      if (!/^[A-Za-z0-9-]{1,64}$/u.test(headerName)) {
        throw new TypeError("MCP header name is invalid.");
      }
      const target = describeTarget(server);
      // The token is typed in the isolated key-entry window and joined to
      // its header here, so it never passes through the main window.
      return openSecureKeyEntry(
        {
          confirmation: [
            `Name: ${server.name}`,
            `Connects to: ${target}`,
            `Header: ${headerName} (the token you entered)`,
            "",
            "Its tools will be offered in chat, and Teyrin will ask you before each one runs. The token is never shown in the main Teyrin window.",
          ].join("\n"),
          fieldLabel: "Access token",
          heading: `Add MCP server ${server.name}`,
          label: `${server.name} access token`,
          resource: { identifier: target, label: "MCP server" },
          secretKind: "password",
          target: "mcp_token",
        },
        async (rawToken) => {
          const token = rawToken.trim();
          if (
            !token ||
            /\s/u.test(token.replace(/^(?:bearer|basic)\s+/iu, ""))
          ) {
            throw new TypeError("Enter a single-line access token.");
          }
          const value =
            headerName.toLowerCase() === "authorization" &&
            !/^(?:bearer|basic)\s/iu.test(token)
              ? `Bearer ${token}`
              : token;
          return requireFounderRuntime().addMcpServer({
            ...server,
            headers: { [headerName]: value },
          });
        },
      );
    },
  );
  secureHandle(
    "teyrin:mcp:add-local-with-secrets",
    "preferences.write",
    async (input: unknown) => {
      const record = requireRecord(input);
      for (const key of Object.keys(record)) {
        if (!["args", "command", "cwd", "envNames", "name"].includes(key)) {
          throw new TypeError("Local MCP server request has unexpected keys.");
        }
      }
      const names = assertMcpSecretEnvNames(record["envNames"]);
      if (names.length === 0) {
        throw new TypeError("List at least one environment variable name.");
      }
      const server = assertMcpServerRequest({
        args: record["args"],
        command: record["command"],
        ...(record["cwd"] !== undefined ? { cwd: record["cwd"] } : {}),
        name: record["name"],
        transport: "stdio",
      });
      const target = describeTarget(server);
      // Each value is typed in the isolated key-entry window, one window per
      // variable; the last window confirms the whole server once.
      const values: Record<string, string> = {};
      let added: unknown;
      for (const [index, name] of names.entries()) {
        const last = index === names.length - 1;
        await openSecureKeyEntry(
          {
            ...(last
              ? {
                  confirmation: [
                    `Name: ${server.name}`,
                    `Runs on this computer: ${target}`,
                    `Environment variables: ${names.join(", ")} (the values you entered)`,
                    "",
                    "Its tools will be offered in chat, and Teyrin will ask you before each one runs. The values are never shown in the main Teyrin window.",
                  ].join("\n"),
                }
              : { deferConfirmation: true }),
            fieldLabel:
              names.length > 1
                ? `${name} (${index + 1} of ${names.length})`
                : name,
            heading: `Add MCP server ${server.name}`,
            label: `${server.name} ${name}`,
            resource: { identifier: target, label: "MCP server" },
            secretKind: "password",
            target: "mcp_env",
          },
          async (value) => {
            values[name] = value;
            if (!last) return { collected: true };
            added = await requireFounderRuntime().addMcpServer({
              ...server,
              env: { ...values },
            });
            return added;
          },
        );
      }
      return added;
    },
  );
  secureHandle(
    "teyrin:mcp:remove",
    "preferences.write",
    async (id: unknown) => {
      const servers = await requireFounderRuntime().removeMcpServer(id);
      if (typeof id === "string") await dropCloudCopy(id);
      return servers;
    },
  );
  secureHandle(
    "teyrin:mcp:set-enabled",
    "preferences.write",
    (input: unknown) => {
      const record = (input ?? {}) as Record<string, unknown>;
      return requireFounderRuntime().setMcpServerEnabled(
        record["id"],
        record["enabled"],
      );
    },
  );
  secureHandle(
    "teyrin:mcp:set-allow-read-only",
    "preferences.write",
    (input: unknown) => {
      const record = (input ?? {}) as Record<string, unknown>;
      return requireFounderRuntime().setMcpServerAllowReadOnly(
        record["id"],
        record["allow"],
      );
    },
  );
  secureHandle(
    "teyrin:mcp:auto-read-only-runs",
    "action.read",
    (serverId?: unknown) =>
      requireFounderRuntime().listMcpAutoReadOnlyRuns(serverId),
  );
  secureHandle("teyrin:mcp:test", "preferences.write", (id: unknown) =>
    requireFounderRuntime().testMcpServer(id),
  );
  secureHandle(
    "teyrin:mcp:connect-oauth",
    "preferences.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const allowedKeys = new Set(["clientId", "name", "url"]);
      for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
          throw new TypeError(
            "MCP OAuth connection request has unexpected keys.",
          );
        }
      }
      const rawName = record["name"];
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/u.test(name)) {
        throw new TypeError(
          "MCP server name must use letters, numbers, spaces, dots or dashes (up to 40).",
        );
      }
      const rawUrl = record["url"];
      if (typeof rawUrl !== "string") {
        throw new TypeError("MCP OAuth server URL is invalid.");
      }
      const safeUrl = assertPublicHttpsUrlSync(
        rawUrl.trim(),
        "MCP OAuth server URL",
      );
      const rawClientId = record["clientId"];
      if (
        rawClientId !== undefined &&
        (typeof rawClientId !== "string" ||
          rawClientId.trim().length > 512 ||
          /[\s\p{C}]/u.test(rawClientId.trim()))
      ) {
        throw new TypeError("MCP OAuth Client ID is invalid.");
      }
      const clientId =
        typeof rawClientId === "string" && rawClientId.trim().length > 0
          ? rawClientId.trim()
          : undefined;
      return requireFounderRuntime().connectMcpServerOAuth({
        ...(clientId ? { clientId } : {}),
        name,
        url: safeUrl.toString(),
      });
    },
  );
  secureHandle("teyrin:deploy-targets:status", "developer.configure", () =>
    requireFounderRuntime().getDeployTargetStatus(),
  );
  secureHandle(
    "teyrin:deploy-targets:save",
    "developer.configure",
    (input: unknown) => {
      // Deploy tokens are typed in the isolated key-entry window; the main
      // window only says which provider (and Vercel team) to connect.
      const record = requireRecord(input);
      const provider = record["provider"];
      if (provider !== "netlify" && provider !== "vercel") {
        throw new TypeError("Unsupported deploy target provider.");
      }
      if ("token" in record) {
        throw new TypeError(
          "Enter deploy tokens in Teyrin's secure key window.",
        );
      }
      const rawTeam = record["teamId"];
      const teamId =
        provider === "vercel" &&
        typeof rawTeam === "string" &&
        rawTeam.trim().length > 0
          ? rawTeam.trim()
          : undefined;
      if (teamId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(teamId)) {
        throw new TypeError("Vercel team ID is invalid.");
      }
      return openSecureKeyEntry(
        {
          label:
            provider === "vercel"
              ? "Vercel deploy token"
              : "Netlify deploy token",
          ...(teamId
            ? { resource: { identifier: teamId, label: "Vercel team" } }
            : {}),
          target: provider,
        },
        async (token) =>
          requireFounderRuntime().saveDeployTarget({
            provider,
            token,
            ...(teamId ? { teamId } : {}),
          }),
      );
    },
  );
  secureHandle(
    "teyrin:deploy-targets:remove",
    "developer.configure",
    (provider: unknown) => requireFounderRuntime().removeDeployTarget(provider),
  );
  secureHandle("teyrin:personal-mail:list", "developer.configure", () =>
    requireFounderRuntime().listPersonalMailAccounts(),
  );
  secureHandle(
    "teyrin:personal-mail:add",
    "developer.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      if ("password" in record) {
        throw new TypeError(
          "Enter email app passwords in Teyrin's secure key window.",
        );
      }
      const account = displayAccountIdentifier(record["email"], "Email");
      // The app password is typed in the isolated key-entry window.
      return openSecureKeyEntry(
        {
          confirmation: `Verify and save the email account ${account} with the app password you entered? Teyrin signs in to check it, then keeps the password in encrypted secure storage. It is never shown in the main Teyrin window.`,
          fieldLabel: "App password",
          heading: `Add email account ${account}`,
          label: "Email app password",
          resource: { identifier: account, label: "Email account" },
          secretKind: "password",
          target: "mail_password",
        },
        async (password) =>
          requireFounderRuntime().addPersonalMailAccount({
            ...record,
            password: password.trim(),
          }),
      );
    },
  );
  secureHandle(
    "teyrin:personal-mail:remove",
    "developer.configure",
    (accountId: unknown) =>
      requireFounderRuntime().removePersonalMailAccount(accountId),
  );
  secureHandle(
    "teyrin:personal-mail:test",
    "developer.configure",
    async (accountId: unknown) =>
      requireFounderRuntime().testPersonalMailAccount(accountId),
  );
  secureHandle("teyrin:personal-calendars:list", "developer.configure", () =>
    requireFounderRuntime().listPersonalCalendars(),
  );
  secureHandle(
    "teyrin:personal-calendars:add",
    "developer.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      if ("password" in record) {
        throw new TypeError(
          "Enter calendar app passwords in Teyrin's secure key window.",
        );
      }
      const rawUsername = record["username"];
      if (typeof rawUsername !== "string" || rawUsername.trim() === "") {
        // Public calendar links need no password.
        return requireFounderRuntime().addPersonalCalendar(record);
      }
      const account = displayAccountIdentifier(rawUsername, "Calendar");
      return openSecureKeyEntry(
        {
          confirmation: `Verify and save the calendar account ${account} with the app password you entered? Teyrin signs in to check it, then keeps the password in encrypted secure storage. It is never shown in the main Teyrin window.`,
          fieldLabel: "App password",
          heading: `Add calendar account ${account}`,
          label: "Calendar app password",
          resource: { identifier: account, label: "Calendar account" },
          secretKind: "password",
          target: "calendar_password",
        },
        async (password) =>
          requireFounderRuntime().addPersonalCalendar({
            ...record,
            password: password.trim(),
          }),
      );
    },
  );
  secureHandle(
    "teyrin:personal-calendars:remove",
    "developer.configure",
    (accountId: unknown) =>
      requireFounderRuntime().removePersonalCalendar(accountId),
  );
}

function displayAccountIdentifier(value: unknown, kind: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 320 || /[\p{C}]/u.test(text)) {
    throw new TypeError(`${kind} account name is invalid.`);
  }
  return text;
}
