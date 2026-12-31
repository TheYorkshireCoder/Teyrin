import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { Menu } from "../Menu";
import { Icon } from "../../components";
import { errorMessage, relativeTime } from "../../types/app";
import { BrandLogo } from "../BrandLogos";
import {
  CalendarAccountDrawer,
  getPersonalCalendarBridge,
  type PersonalCalendarAccountView,
} from "./CalendarAccountDrawer";
import {
  CloudConnectorOptInSwitch,
  ShareAllConnectionsSwitch,
  getCloudConnectorsBridge,
  resolveCloudPromotionTarget,
  type CloudConnectorsListStateView,
} from "./CloudConnectorOptInSwitch";
import {
  CONNECTOR_META,
  DIRECTORY_FILTERS,
  FALLBACK_CONNECTOR_DIRECTORY,
  getConnectorSubtitle,
  matchesDirectoryFilter,
  type DirectoryFilterId,
} from "./connector-directory-data";
import {
  ConnectedToolsPanel,
  ConnectorSetupDrawer,
  getDeployTargetsBridge,
  type DeployTargetStatusView,
} from "./ConnectorSetupDrawer";
import { CustomConnectorDrawer } from "./CustomConnectorDrawer";
import { GitHubConnectorPanel } from "./GitHubConnectorPanel";
import {
  PersonalMailDrawer,
  getPersonalMailBridge,
  type PersonalMailAccountView,
} from "./PersonalMailDrawer";
import { THIS_COMPUTER } from "../../utils/platform-copy";

import {
  type ExtendedConnectorEntry,
  describeGitHubAttention,
  type ExtendedGoogleOAuthStatus,
  type ClaudeCliMcpStateView,
  DEFAULT_CLAUDE_CLI_MCP_NOTICE,
  INITIAL_CLAUDE_CLI_MCP_STATE,
  getClaudeCliMcpBridge,
  claudeConnectorStatusTone,
  LIVE_PROBE_TIMEOUT_MS,
  FORCE_PROBE_TIMEOUT_MS,
  CLAUDE_CLI_MCP_PROBE_TIMEOUT_MS,
  type CachedMcpServerSummaryV1,
  type ConnectionsSummaryCacheV1,
  sanitizeCachedDisplayLabel,
  sanitizeCachedMcpTarget,
  readConnectionsCache,
  writeConnectionsCache,
  withProbeTimeout,
  normalizeUrlForMatch,
  mergeDirectoryWithAvailability,
  groupAvailableEntries,
  isHiddenCustomAppEntry,
  PERSONAL_CALENDARS_ENTRY,
  formatMcpHost,
  formatCalendarsSummary,
  LIFECYCLE_LABELS,
  resolveBuiltInProvider,
  findMatchingMcpServer,
  formatAccountsSummary,
} from "./connections-settings-helpers";

export interface ConnectionsSettingsTabProps {
  /** Technical settings shown in the "For developers" part. */
  readonly developerContent?: ReactNode;
  readonly developerOpen?: boolean;
  readonly focusConnectionRequest?: {
    readonly connectionId: string;
    readonly nonce: number;
  } | null;
}

export function ConnectionsSettingsTab({
  developerContent,
  developerOpen = false,
  focusConnectionRequest = null,
}: ConnectionsSettingsTabProps = {}) {
  const [directory, setDirectory] = useState<readonly ExtendedConnectorEntry[]>(
    () => mergeDirectoryWithAvailability(FALLBACK_CONNECTOR_DIRECTORY),
  );
  const [catalogue, setCatalogue] = useState<
    readonly ConnectorDefinitionView[]
  >([]);
  const [connections, setConnections] = useState<
    readonly ConnectionSummaryView[]
  >([]);
  const [mcpServers, setMcpServers] = useState<readonly McpServerView[]>([]);
  const [devState, setDevState] = useState<DeveloperDesktopStateView | null>(
    null,
  );
  const [googleState, setGoogleState] = useState<GoogleDesktopStateView | null>(
    null,
  );
  const [googleOAuthStatus, setGoogleOAuthStatus] =
    useState<GoogleOAuthConfigStatusView | null>(null);
  const [msState, setMsState] = useState<MicrosoftDesktopState | null>(null);
  const [msOAuthStatus, setMsOAuthStatus] =
    useState<MicrosoftOAuthConfigStatusView | null>(null);
  const [personalMailAccounts, setPersonalMailAccounts] = useState<
    readonly PersonalMailAccountView[]
  >([]);
  const [personalCalendars, setPersonalCalendars] = useState<
    readonly PersonalCalendarAccountView[]
  >([]);
  const [deployStatus, setDeployStatus] =
    useState<DeployTargetStatusView | null>(null);
  const [cloudConnectorsState, setCloudConnectorsState] =
    useState<CloudConnectorsListStateView | null>(null);

  const [cachedSummary] = useState<ConnectionsSummaryCacheV1 | null>(() =>
    readConnectionsCache(),
  );
  const [liveHydrated, setLiveHydrated] = useState(false);
  const [initialLoading, setInitialLoading] = useState(
    () => cachedSummary === null,
  );
  const [backgroundRefreshing, setBackgroundRefreshing] = useState(
    () => cachedSummary !== null,
  );
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<DirectoryFilterId>("all");
  const [openDrawerId, setOpenDrawerId] = useState<string | null>(null);

  useEffect(() => {
    const rawId = focusConnectionRequest?.connectionId?.trim();
    if (!rawId) return;
    const normalized = rawId.toLowerCase();
    const mappedId = normalized === "google" ? "google_drive" : normalized;
    setSearch("");
    setFilter("all");
    setOpenDrawerId(mappedId);
    const frame = requestAnimationFrame(() => {
      const target =
        document.querySelector(
          `[data-connector-id="${CSS.escape(mappedId)}"]`,
        ) ??
        document.querySelector(
          `[data-connector-id="${CSS.escape(normalized)}"]`,
        );
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusConnectionRequest]);
  const [customConnectorOpen, setCustomConnectorOpen] = useState(false);
  const [customAppsExpanded, setCustomAppsExpanded] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [busyConnectorId, setBusyConnectorId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [msError, setMsError] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<{
    readonly userCode: string;
    readonly verificationUri: string;
  } | null>(null);
  const [repoChoice, setRepoChoice] = useState("");
  const [googleChoice, setGoogleChoice] = useState("");

  // Official MCP Registry browser + one-click prefill state
  const [registryOpen, setRegistryOpen] = useState(false);
  const [registryQuery, setRegistryQuery] = useState("");
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryResult, setRegistryResult] =
    useState<McpRegistryBrowseResultView | null>(null);
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [prefillConnector, setPrefillConnector] = useState<{
    readonly name: string;
    readonly url: string;
    readonly verifiedByTeyrin: boolean;
  } | null>(null);

  // Opt-in local Claude Code CLI connectors state
  const [claudeCliMcp, setClaudeCliMcp] = useState<ClaudeCliMcpStateView>(
    INITIAL_CLAUDE_CLI_MCP_STATE,
  );
  const [claudeCliMcpBusy, setClaudeCliMcpBusy] = useState(false);
  const [claudeCliMcpError, setClaudeCliMcpError] = useState<string | null>(
    null,
  );

  const connectAttemptRef = useRef(0);
  const cancelledAttemptRef = useRef<number | null>(null);
  const refreshGenerationRef = useRef(0);
  const registryLoadedOnceRef = useRef(false);

  async function loadMcpRegistry(query = registryQuery, forceRefresh = false) {
    const browseRegistry = window.teyrin?.mcp?.browseRegistry;
    if (!browseRegistry) {
      setRegistryError(
        "Official MCP Registry browsing is unavailable in this build.",
      );
      return;
    }
    setRegistryLoading(true);
    setRegistryError(null);
    try {
      const result = await browseRegistry({
        ...(forceRefresh ? { forceRefresh: true } : {}),
        ...(query.trim() ? { query: query.trim() } : {}),
      });
      setRegistryResult(result);
    } catch (error) {
      setRegistryError(
        errorMessage(
          error,
          "Could not reach the official MCP Registry right now.",
        ),
      );
    } finally {
      setRegistryLoading(false);
    }
  }

  function handleToggleRegistry() {
    setRegistryOpen((prev) => {
      const next = !prev;
      if (next && !registryLoadedOnceRef.current) {
        registryLoadedOnceRef.current = true;
        void loadMcpRegistry(registryQuery, false);
      }
      return next;
    });
  }

  function openPrefilledCustomConnector(server: McpRegistryServerView) {
    // Registry identifiers often contain slashes or exceed the local name limit.
    const alias =
      server.name
        .replace(/[^A-Za-z0-9 ._-]+/gu, " ")
        .replace(/^[^A-Za-z0-9]+/u, "")
        .replace(/ +/gu, " ")
        .slice(0, 40)
        .trim() || "MCP server";
    const endpoint =
      server.endpointUrl === "https://mcp.context7.com/mcp"
        ? "https://mcp.context7.com/mcp/oauth"
        : server.endpointUrl;
    setPrefillConnector({
      name: alias,
      url: endpoint,
      verifiedByTeyrin: server.verifiedByTeyrin,
    });
    setCustomConnectorOpen(true);
  }

  async function refreshAll(force = false) {
    const generation = ++refreshGenerationRef.current;
    if (force) {
      setRefreshing(true);
    } else if (!initialLoading) {
      setBackgroundRefreshing(true);
    }
    const timeoutMs = force ? FORCE_PROBE_TIMEOUT_MS : LIVE_PROBE_TIMEOUT_MS;
    try {
      const mailBridge = getPersonalMailBridge();
      const calendarBridge = getPersonalCalendarBridge();
      const deployBridge = getDeployTargetsBridge();
      const claudeCliBridge = getClaudeCliMcpBridge();
      if (claudeCliBridge?.getClaudeCliMcp) {
        void withProbeTimeout(
          claudeCliBridge.getClaudeCliMcp(),
          CLAUDE_CLI_MCP_PROBE_TIMEOUT_MS,
        ).then((claudeMcp) => {
          if (
            claudeMcp === undefined ||
            generation !== refreshGenerationRef.current
          ) {
            return;
          }
          setClaudeCliMcp({
            cliInstalled: Boolean(claudeMcp.cliInstalled),
            complianceNotice:
              claudeMcp.complianceNotice?.trim() ||
              DEFAULT_CLAUDE_CLI_MCP_NOTICE,
            connectors: Array.isArray(claudeMcp.connectors)
              ? claudeMcp.connectors
              : [],
            enabled: Boolean(claudeMcp.enabled),
            ...(typeof claudeMcp.error === "string" && claudeMcp.error.trim()
              ? { error: claudeMcp.error.trim() }
              : {}),
          });
        });
      }
      const settled = await Promise.allSettled([
        withProbeTimeout(window.teyrin?.connectors?.directory?.(), timeoutMs),
        withProbeTimeout(window.teyrin?.connectors?.catalogue(), timeoutMs),
        withProbeTimeout(window.teyrin?.connections?.list(), timeoutMs),
        withProbeTimeout(window.teyrin?.mcp?.list(), timeoutMs),
        withProbeTimeout(
          force
            ? window.teyrin?.developer?.refreshState()
            : window.teyrin?.developer?.getState(),
          timeoutMs,
        ),
        withProbeTimeout(
          force
            ? window.teyrin?.google?.refresh()
            : window.teyrin?.google?.getState(),
          timeoutMs,
        ),
        withProbeTimeout(window.teyrin?.google?.oauthStatus?.(), timeoutMs),
        withProbeTimeout(window.teyrin?.microsoft?.getState(), timeoutMs),
        withProbeTimeout(window.teyrin?.microsoft?.oauthStatus?.(), timeoutMs),
        withProbeTimeout(mailBridge?.list?.(), timeoutMs),
        withProbeTimeout(calendarBridge?.list?.(), timeoutMs),
        withProbeTimeout(deployBridge?.status?.(), timeoutMs),
        withProbeTimeout(
          getCloudConnectorsBridge()?.listCloudConnectors?.(),
          timeoutMs,
        ),
      ]);
      if (generation !== refreshGenerationRef.current) return;

      const settledValue = <T,>(index: number): T | undefined => {
        const res = settled[index];
        return res && res.status === "fulfilled"
          ? (res.value as T | undefined)
          : undefined;
      };

      const dir = settledValue<readonly ExtendedConnectorEntry[]>(0);
      const cat = settledValue<readonly ConnectorDefinitionView[]>(1);
      const conns = settledValue<readonly ConnectionSummaryView[]>(2);
      const mcps = settledValue<readonly McpServerView[]>(3);
      const dev = settledValue<DeveloperDesktopStateView | null>(4);
      const goog = settledValue<GoogleDesktopStateView | null>(5);
      const googOAuth = settledValue<GoogleOAuthConfigStatusView | null>(6);
      const ms = settledValue<MicrosoftDesktopState | null>(7);
      const msOAuth = settledValue<MicrosoftOAuthConfigStatusView | null>(8);
      const mailList = settledValue<readonly PersonalMailAccountView[]>(9);
      const calList = settledValue<readonly PersonalCalendarAccountView[]>(10);
      const depStat = settledValue<DeployTargetStatusView | null>(11);
      const cloudConns = settledValue<CloudConnectorsListStateView | null>(12);

      if (dir !== undefined) {
        setDirectory(mergeDirectoryWithAvailability(dir));
      }
      if (cat !== undefined) setCatalogue(cat);
      if (conns !== undefined) setConnections(conns);
      if (mcps !== undefined) setMcpServers(mcps);
      if (dev !== undefined) setDevState(dev);
      if (goog !== undefined) setGoogleState(goog);
      if (googOAuth !== undefined) setGoogleOAuthStatus(googOAuth);
      if (ms !== undefined) setMsState(ms);
      if (msOAuth !== undefined) setMsOAuthStatus(msOAuth);
      if (mailList !== undefined) setPersonalMailAccounts(mailList);
      if (calList !== undefined) setPersonalCalendars(calList);
      if (depStat !== undefined) setDeployStatus(depStat);
      if (cloudConns !== undefined) setCloudConnectorsState(cloudConns);
      setLiveHydrated(true);
    } finally {
      if (generation === refreshGenerationRef.current) {
        setInitialLoading(false);
        setBackgroundRefreshing(false);
        if (force) setRefreshing(false);
      }
    }
  }

  useEffect(() => {
    void refreshAll(false);
    const stopCode = window.teyrin?.developer?.onDeviceCode?.(setDeviceCode);
    return () => {
      stopCode?.();
    };
  }, []);

  useEffect(() => {
    if (!msState?.authorisationPending) return;
    let stopped = false;
    let timer: number;
    async function checkMicrosoft() {
      try {
        const next = await window.teyrin!.microsoft.getState();
        if (stopped) return;
        if (!next.authorisationPending) {
          setMsState(next);
          const added = next.connections.some(
            (item) => !msState?.connections.some((old) => old.id === item.id),
          );
          setStatus((current) =>
            current === "Finish signing in with Microsoft in your browser."
              ? added
                ? "Signed in with Microsoft. Manage this account under Microsoft 365."
                : "Microsoft sign-in did not complete. Try again."
              : current,
          );
          return;
        }
      } catch {
        // A transient IPC error must not be reported as completed consent.
      }
      if (!stopped) timer = window.setTimeout(checkMicrosoft, 1500);
    }
    timer = window.setTimeout(checkMicrosoft, 1000);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [msState]);

  useEffect(() => {
    if (!openMenuId) return;
    function handleCloseMenu(event: KeyboardEvent | MouseEvent) {
      if (event instanceof KeyboardEvent) {
        if (event.key === "Escape") setOpenMenuId(null);
        return;
      }
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".conn-menu-wrap")) {
        setOpenMenuId(null);
      }
    }
    window.addEventListener("keydown", handleCloseMenu);
    window.addEventListener("mousedown", handleCloseMenu);
    return () => {
      window.removeEventListener("keydown", handleCloseMenu);
      window.removeEventListener("mousedown", handleCloseMenu);
    };
  }, [openMenuId]);

  function cancelConnectorAction(connectorId: string) {
    cancelledAttemptRef.current = connectAttemptRef.current;
    setBusyConnectorId((current) => (current === connectorId ? null : current));
    if (connectorId === "github") {
      setDeviceCode(null);
    }
    setStatus("Cancelled sign-in.");
  }

  async function connectBuiltIn(
    provider: ConnectorProviderView,
    rowId: string = provider,
  ) {
    const attemptId = ++connectAttemptRef.current;
    cancelledAttemptRef.current = null;
    setBusyConnectorId(rowId);
    setStatus(null);
    setDeviceCode(null);
    if (provider === "google") setGoogleError(null);
    if (provider === "microsoft") setMsError(null);
    try {
      if (provider === "github") {
        await window.teyrin!.developer.connectGitHubWithBrowser();
      } else if (provider === "google") {
        await window.teyrin!.google.connect();
      } else if (provider === "microsoft") {
        await window.teyrin!.microsoft.connect();
        if (cancelledAttemptRef.current === attemptId) return;
        // The native call returns when the browser opens, before consent.
        setStatus("Finish signing in with Microsoft in your browser.");
        setMsState((previous) => ({
          configured: true,
          connections: previous?.connections ?? [],
          authorisationPending: true,
        }));
        return;
      } else {
        setOpenDrawerId(rowId);
        setBusyConnectorId((current) => (current === rowId ? null : current));
        return;
      }
      if (cancelledAttemptRef.current === attemptId) return;
      await refreshAll(true);
      setStatus("Connected.");
    } catch (error) {
      if (cancelledAttemptRef.current === attemptId) return;
      const msg = errorMessage(error, "Connection could not be completed.");
      if (provider === "google") {
        setGoogleError(msg);
        setOpenDrawerId(rowId);
      } else if (provider === "microsoft") {
        setMsError(msg);
        setStatus(msg);
        setOpenDrawerId("microsoft");
      } else {
        setStatus(msg);
      }
    } finally {
      if (cancelledAttemptRef.current !== attemptId) {
        setBusyConnectorId((current) => (current === rowId ? null : current));
      }
    }
  }

  async function disconnectAccount(
    provider: ConnectorProviderView,
    connectionId: string,
    rowId: string = provider,
  ) {
    setBusyConnectorId(rowId);
    setOpenMenuId(null);
    setStatus(null);
    try {
      if (provider === "google") {
        await window.teyrin!.google.disconnect(connectionId);
      } else if (provider === "microsoft") {
        await window.teyrin!.microsoft.disconnect(connectionId);
      } else {
        await window.teyrin!.developer.disconnect(connectionId);
      }
      await refreshAll(false);
      setStatus("Disconnected.");
    } catch (error) {
      setStatus(errorMessage(error, "Could not disconnect."));
    } finally {
      setBusyConnectorId((current) => (current === rowId ? null : current));
    }
  }

  async function removeDeployTarget(provider: "netlify" | "vercel") {
    const bridge = getDeployTargetsBridge();
    if (!bridge?.remove) return;
    setBusyConnectorId(provider);
    setOpenMenuId(null);
    try {
      const next = await bridge.remove(provider);
      setDeployStatus(next);
      await refreshAll(false);
      setStatus(
        `${provider === "vercel" ? "Vercel" : "Netlify"} deploy token removed.`,
      );
    } catch (error) {
      setStatus(errorMessage(error, "Could not remove deploy token."));
    } finally {
      setBusyConnectorId((current) => (current === provider ? null : current));
    }
  }

  async function removeMcpServer(server: McpServerView, rowId: string) {
    const mcp = window.teyrin?.mcp;
    if (!mcp) return;
    setBusyConnectorId(rowId);
    setOpenMenuId(null);
    try {
      await mcp.remove(server.id);
      await refreshAll(false);
      setStatus(`${server.name} disconnected.`);
    } catch (error) {
      setStatus(errorMessage(error, `Could not disconnect ${server.name}.`));
    } finally {
      setBusyConnectorId((current) => (current === rowId ? null : current));
    }
  }

  async function approveGitHubRepo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!repoChoice) return;
    const [connectionId, providerRepositoryId] = repoChoice.split(":");
    if (!connectionId || !providerRepositoryId) return;
    setBusyConnectorId("github");
    try {
      const repo = devState?.githubRepositories.find(
        (r) =>
          r.connectionId === connectionId &&
          r.providerRepositoryId === providerRepositoryId,
      );
      await window.teyrin!.developer.grantGitHubRepository({
        connectionId,
        providerRepositoryId,
        ...(repo?.defaultBranch ? { ref: repo.defaultBranch } : {}),
      });
      setRepoChoice("");
      await refreshAll(false);
      setStatus("Repository enabled.");
    } catch (error) {
      setStatus(errorMessage(error, "Repository could not be enabled."));
    } finally {
      setBusyConnectorId((current) => (current === "github" ? null : current));
    }
  }

  async function enableGoogleResource(
    event: FormEvent<HTMLFormElement>,
    rowId: string,
  ) {
    event.preventDefault();
    const googConn = connections.find((c) => c.provider === "google");
    if (!googConn || !googleChoice) return;
    setBusyConnectorId(rowId);
    try {
      await window.teyrin!.google.grant({
        connectionId: googConn.connectionId,
        resourceOptionId: googleChoice,
      });
      setGoogleChoice("");
      await refreshAll(false);
      setStatus("Google resource enabled.");
    } catch (error) {
      setStatus(errorMessage(error, "Google resource could not be enabled."));
    } finally {
      setBusyConnectorId((current) => (current === rowId ? null : current));
    }
  }

  async function copyGitHubDiagnosis() {
    setBusyConnectorId("github");
    try {
      const text = await window.teyrin!.developer.copyGitHubDiagnosis();
      await navigator.clipboard.writeText(text);
      setStatus("Safe GitHub diagnosis copied.");
    } catch (error) {
      setStatus(errorMessage(error, "Diagnosis could not be copied."));
    } finally {
      setBusyConnectorId((current) => (current === "github" ? null : current));
    }
  }

  const isMsConfigured = Boolean(
    msState?.configured || msOAuthStatus?.configured,
  );
  const extendedGoogleStatus =
    googleOAuthStatus as ExtendedGoogleOAuthStatus | null;

  const directoryWithCalendars = useMemo(() => {
    if (directory.some((entry) => entry.id === "personal_calendars")) {
      return directory;
    }
    const calIdx = directory.findIndex(
      (entry) => entry.id === "google_calendar",
    );
    if (calIdx < 0) return [...directory, PERSONAL_CALENDARS_ENTRY];
    return [
      ...directory.slice(0, calIdx + 1),
      PERSONAL_CALENDARS_ENTRY,
      ...directory.slice(calIdx + 1),
    ];
  }, [directory]);

  const effectiveMcpServers = useMemo<readonly McpServerView[]>(() => {
    if (liveHydrated || !cachedSummary) return mcpServers;
    return cachedSummary.mcpServers.map((srv) => ({
      enabled: srv.enabled,
      envNames: [],
      headerNames: [],
      id: srv.id,
      name: srv.name,
      status: srv.status,
      target: srv.target,
      tools: Array.from(
        { length: srv.toolCount },
        (_, idx) => `cached_tool_${idx + 1}`,
      ),
      transport: srv.transport,
    }));
  }, [cachedSummary, liveHydrated, mcpServers]);

  const cachedConnectedSet = useMemo(
    () =>
      !liveHydrated && cachedSummary
        ? new Set(cachedSummary.connectedIds)
        : null,
    [cachedSummary, liveHydrated],
  );
  const cachedAttentionSet = useMemo(
    () =>
      !liveHydrated && cachedSummary
        ? new Set(cachedSummary.needsAttentionIds)
        : null,
    [cachedSummary, liveHydrated],
  );

  const enrichedEntries = useMemo(() => {
    return directoryWithCalendars.map((entry) => {
      const meta = CONNECTOR_META[entry.id];
      const provider = resolveBuiltInProvider(entry.id);
      const account = provider
        ? connections.find((c) => c.provider === provider)
        : undefined;
      const catDef = provider
        ? catalogue.find((c) => c.provider === provider)
        : undefined;
      const mcpServer = findMatchingMcpServer(entry, effectiveMcpServers);
      const rowMailAccounts = meta?.personalMailProviders
        ? personalMailAccounts.filter((acc) =>
            meta.personalMailProviders!.includes(acc.provider),
          )
        : [];
      const rowCalendars =
        entry.id === "google_calendar"
          ? personalCalendars.filter((cal) => cal.provider === "google_ics")
          : entry.id === "personal_calendars"
            ? personalCalendars.filter((cal) => cal.provider !== "google_ics")
            : [];
      const isDeployConfigured =
        (entry.id === "vercel" && Boolean(deployStatus?.vercel.configured)) ||
        (entry.id === "netlify" && Boolean(deployStatus?.netlify.configured));
      const isMsConnected =
        entry.id === "microsoft" && (msState?.connections.length ?? 0) > 0;
      const isGoogleConnected =
        Boolean(meta?.googleService) &&
        Boolean(account && account.lifecycle !== "revoked");
      const isConnected =
        Boolean(cachedConnectedSet?.has(entry.id)) ||
        Boolean(entry.connected) ||
        Boolean(account && account.lifecycle !== "revoked") ||
        isMsConnected ||
        isGoogleConnected ||
        rowMailAccounts.length > 0 ||
        rowCalendars.length > 0 ||
        isDeployConfigured ||
        Boolean(mcpServer && mcpServer.enabled);
      const needsAttention =
        Boolean(cachedAttentionSet?.has(entry.id)) ||
        account?.lifecycle === "degraded" ||
        account?.lifecycle === "reconnect_required" ||
        rowMailAccounts.some((acc) => acc.status === "error") ||
        rowCalendars.some((cal) => cal.status === "error") ||
        Boolean(mcpServer?.enabled && mcpServer.status !== "ready");

      return {
        account,
        catDef,
        entry,
        isConnected,
        isDeployConfigured,
        isGoogleConnected,
        isMsConnected,
        mcpServer,
        meta,
        needsAttention,
        provider,
        rowCalendars,
        rowMailAccounts,
      };
    });
  }, [
    cachedAttentionSet,
    cachedConnectedSet,
    catalogue,
    connections,
    deployStatus,
    directoryWithCalendars,
    effectiveMcpServers,
    msState,
    personalCalendars,
    personalMailAccounts,
  ]);

  const customMcpServers = useMemo(() => {
    const matchedIds = new Set(
      enrichedEntries
        .map((item) => item.mcpServer?.id)
        .filter((id): id is string => Boolean(id)),
    );
    return effectiveMcpServers.filter((server) => !matchedIds.has(server.id));
  }, [effectiveMcpServers, enrichedEntries]);

  const connectedMcpEndpointKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const server of effectiveMcpServers) {
      if (server.enabled && server.transport === "http" && server.target) {
        keys.add(normalizeUrlForMatch(server.target));
      }
    }
    return keys;
  }, [effectiveMcpServers]);

  const connectedCount = useMemo(
    () =>
      enrichedEntries.filter((item) => item.isConnected && !item.needsAttention)
        .length +
      customMcpServers.filter((srv) => srv.enabled && srv.status === "ready")
        .length,
    [customMcpServers, enrichedEntries],
  );

  const q = search.trim().toLowerCase();
  const visibleCustomMcpServers = useMemo(() => {
    return customMcpServers.filter((server) => {
      if (filter !== "all" && filter !== "connected" && filter !== "more") {
        return false;
      }
      if (filter === "connected" && !server.enabled) return false;
      if (q) {
        const haystack =
          `${server.name} ${server.target} custom connector mcp`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [customMcpServers, filter, q]);

  const activeCustomMcpServers = useMemo(
    () => visibleCustomMcpServers.filter((srv) => srv.enabled),
    [visibleCustomMcpServers],
  );
  const availableCustomMcpServers = useMemo(
    () => visibleCustomMcpServers.filter((srv) => !srv.enabled),
    [visibleCustomMcpServers],
  );
  const visibleEntries = useMemo(() => {
    return enrichedEntries.filter((item) => {
      const { entry, isConnected, rowMailAccounts } = item;
      if (q) {
        const accountEmails = rowMailAccounts.map((a) => a.email).join(" ");
        const subtitle = getConnectorSubtitle(entry);
        const haystack =
          `${entry.name} ${subtitle} ${entry.tagline} ${entry.description} ${accountEmails}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return matchesDirectoryFilter(entry, filter, isConnected);
    });
  }, [enrichedEntries, filter, q]);

  const activeEntries = useMemo(
    () => visibleEntries.filter((item) => item.isConnected),
    [visibleEntries],
  );
  const primaryAvailableEntries = useMemo(
    () =>
      visibleEntries.filter(
        (item) => !item.isConnected && !isHiddenCustomAppEntry(item.entry),
      ),
    [visibleEntries],
  );
  const customAppAvailableEntries = useMemo(
    () =>
      visibleEntries.filter(
        (item) => !item.isConnected && isHiddenCustomAppEntry(item.entry),
      ),
    [visibleEntries],
  );

  function resolveAccountIdentity(
    item: (typeof enrichedEntries)[number],
  ): string | undefined {
    const {
      account,
      entry,
      isDeployConfigured,
      mcpServer,
      rowCalendars,
      rowMailAccounts,
    } = item;
    if (entry.id === "microsoft" && msState?.connections[0]) {
      return msState.connections[0].userPrincipalName;
    }
    if (account && account.lifecycle !== "revoked" && account.displayIdentity) {
      return account.displayIdentity;
    }
    if (rowMailAccounts[0]?.email) {
      return rowMailAccounts.length === 1
        ? rowMailAccounts[0].email
        : `${rowMailAccounts[0].email} +${rowMailAccounts.length - 1}`;
    }
    if (rowCalendars[0]?.label) {
      return rowCalendars.length === 1
        ? rowCalendars[0].label
        : `${rowCalendars[0].label} +${rowCalendars.length - 1}`;
    }
    if (isDeployConfigured) {
      return entry.id === "vercel" && deployStatus?.vercel.teamId
        ? deployStatus.vercel.teamId
        : "Token saved";
    }
    if (mcpServer && mcpServer.tools.length > 0) {
      return `${mcpServer.tools.length} tool${mcpServer.tools.length === 1 ? "" : "s"}`;
    }
    if (!liveHydrated && cachedSummary?.identities[entry.id]) {
      return cachedSummary.identities[entry.id];
    }
    return undefined;
  }

  useEffect(() => {
    if (!liveHydrated) return;
    const connectedIds: string[] = [];
    const needsAttentionIds: string[] = [];
    const identities: Record<string, string> = {};
    for (const item of enrichedEntries) {
      if (item.isConnected) {
        connectedIds.push(item.entry.id);
        const rawIdentity = resolveAccountIdentity(item);
        const safeIdentity = sanitizeCachedDisplayLabel(rawIdentity);
        if (safeIdentity) identities[item.entry.id] = safeIdentity;
      }
      if (item.needsAttention) {
        needsAttentionIds.push(item.entry.id);
      }
    }
    const cachedMcpServers: CachedMcpServerSummaryV1[] = mcpServers
      .map((srv): CachedMcpServerSummaryV1 | null => {
        const safeId = sanitizeCachedDisplayLabel(srv.id);
        const safeName = sanitizeCachedDisplayLabel(srv.name);
        if (!safeId || !safeName) return null;
        return {
          enabled: srv.enabled,
          id: safeId,
          name: safeName,
          status: srv.status,
          target: sanitizeCachedMcpTarget(srv.target, srv.transport),
          toolCount: srv.tools.length,
          transport: srv.transport,
        };
      })
      .filter((entry): entry is CachedMcpServerSummaryV1 => entry !== null);

    writeConnectionsCache({
      cachedAt: new Date().toISOString(),
      connectedIds,
      identities,
      mcpServers: cachedMcpServers,
      needsAttentionIds,
      version: 1,
    });
  }, [deployStatus, enrichedEntries, liveHydrated, mcpServers, msState]);

  function renderConnectorRow(
    item: (typeof enrichedEntries)[number],
    section: "active" | "available",
  ) {
    const {
      account,
      catDef,
      entry,
      isConnected,
      isDeployConfigured,
      isGoogleConnected,
      mcpServer,
      meta,
      needsAttention,
      provider,
      rowCalendars,
      rowMailAccounts,
    } = item;

    const cloudPromotionTarget = isConnected
      ? resolveCloudPromotionTarget({
          entryId: entry.id,
          entryName: entry.name,
          isGoogleConnected,
          ...(mcpServer ? { mcpServer } : {}),
        })
      : undefined;
    const isPromotedToCloud = Boolean(
      cloudPromotionTarget &&
      cloudConnectorsState?.connectors.some(
        (c) => c.connectorId === cloudPromotionTarget.connectorId && c.enabled,
      ),
    );

    const isOpen = openDrawerId === entry.id;
    const isMenuOpen = openMenuId === entry.id;
    const isRowBusy = busyConnectorId === entry.id;
    const isPersonalMailRow = Boolean(meta?.personalMailDefaultProvider);
    const isCalendarRow =
      entry.id === "google_calendar" || entry.id === "personal_calendars";
    const github = entry.id === "github" ? devState?.github : undefined;
    const lifecycle: ConnectorLifecycleView =
      catDef && !catDef.available
        ? "unavailable"
        : (account?.lifecycle ?? "connectable");
    const needsReconnect =
      lifecycle === "reconnect_required" || lifecycle === "revoked";

    const baseSubtitle = getConnectorSubtitle(entry);
    let activeSubtitle = baseSubtitle;
    if (isPersonalMailRow) {
      const mailSummary = formatAccountsSummary(
        rowMailAccounts,
        entry.id === "gmail" && account && account.lifecycle !== "revoked"
          ? account.displayIdentity
          : undefined,
      );
      activeSubtitle = mailSummary || baseSubtitle;
    } else if (isCalendarRow) {
      const calSummary = formatCalendarsSummary(
        rowCalendars,
        entry.id === "google_calendar" &&
          account &&
          account.lifecycle !== "revoked"
          ? account.displayIdentity
          : undefined,
      );
      activeSubtitle = calSummary || baseSubtitle;
    } else if (isDeployConfigured) {
      const teamPart =
        entry.id === "vercel" && deployStatus?.vercel.teamId
          ? ` · Team ${deployStatus.vercel.teamId}`
          : "";
      activeSubtitle = `${baseSubtitle} · Deploy token saved${teamPart}`;
    } else if (entry.id === "microsoft" && msState?.connections[0]) {
      activeSubtitle = `${baseSubtitle} · ${msState.connections[0].userPrincipalName}`;
    } else if (
      entry.id === "github" &&
      account &&
      account.lifecycle !== "revoked"
    ) {
      const attentionReason = needsAttention
        ? describeGitHubAttention(github, account)
        : undefined;
      if (attentionReason) {
        activeSubtitle = attentionReason;
      } else {
        const syncPart = account.lastSyncedAt
          ? ` · ${relativeTime(account.lastSyncedAt)}`
          : "";
        activeSubtitle = `${baseSubtitle} · ${account.displayIdentity}${syncPart}`;
      }
    } else if (account && account.lifecycle !== "revoked") {
      const syncPart = account.lastSyncedAt
        ? ` · ${relativeTime(account.lastSyncedAt)}`
        : "";
      activeSubtitle = `${baseSubtitle} · ${account.displayIdentity}${syncPart}`;
    } else if (mcpServer) {
      activeSubtitle = `${baseSubtitle} · ${mcpServer.tools.length > 0 ? `${mcpServer.tools.length} tools` : LIFECYCLE_LABELS.ready}`;
    }

    const showDot = section === "active";
    const dotTone = needsAttention ? "warn" : "ok";
    const accountIdentity =
      section === "active" ? resolveAccountIdentity(item) : undefined;

    const microsoftSignIn = entry.id === "outlook_personal" && (
      <div className="conn-mail-oauth-alt">
        <span className="conn-drawer__hint">
          {msOAuthStatus?.tenantId &&
          ![
            "common",
            "consumers",
            "9188040d-6c67-4c5b-b112-36a304b66dad",
          ].includes(msOAuthStatus.tenantId)
            ? "This Microsoft sign-in is for work or school only. Personal Outlook and Hotmail need a compatible Microsoft app registration."
            : "Use Microsoft sign-in for Outlook mail. Manage this access under Microsoft 365."}
        </span>
        <button
          className="primary-button"
          type="button"
          disabled={isRowBusy || msState?.authorisationPending}
          onClick={() => {
            if (isMsConfigured) {
              void connectBuiltIn("microsoft", entry.id);
            } else {
              setSearch("");
              setFilter("all");
              setOpenDrawerId("microsoft");
              requestAnimationFrame(() =>
                document
                  .querySelector('[data-connector-id="microsoft"]')
                  ?.scrollIntoView({ block: "nearest" }),
              );
            }
          }}
        >
          {msState?.authorisationPending
            ? "Waiting for Microsoft…"
            : isMsConfigured
              ? msOAuthStatus?.source === "builtin"
                ? "Sign in with a work or school account"
                : "Sign in with Microsoft"
              : "Set up Microsoft sign-in"}
        </button>
      </div>
    );

    function handlePrimaryDisconnectedClick() {
      if (isOpen) {
        setOpenDrawerId(null);
        return;
      }
      if (entry.id === "github") {
        void connectBuiltIn("github", "github");
        return;
      }
      if (entry.id === "google_drive") {
        if (extendedGoogleStatus?.readyForSignIn === false) {
          setOpenDrawerId("google_drive");
          return;
        }
        void connectBuiltIn("google", "google_drive");
        return;
      }
      setOpenDrawerId(entry.id);
    }

    return (
      <article
        className={isOpen ? "conn-row conn-row--open" : "conn-row"}
        data-connector-id={entry.id}
        key={entry.id}
      >
        <div className="conn-row__main">
          <div className="conn-row__logo">
            <BrandLogo logoKey={entry.logoKey} size={24} />
          </div>

          <div
            className={
              section === "active"
                ? "conn-row__copy conn-row__copy--clickable"
                : "conn-row__copy"
            }
            onClick={
              section === "active"
                ? () => setOpenDrawerId(isOpen ? null : entry.id)
                : undefined
            }
          >
            <div className="conn-row__title-line">
              <strong className="conn-row__name">{entry.name}</strong>
              {showDot && (
                <span
                  aria-label={needsAttention ? "Needs attention" : "Connected"}
                  className={`conn-dot conn-dot--${dotTone}`}
                  title={needsAttention ? "Needs attention" : "Connected"}
                />
              )}
              {isHiddenCustomAppEntry(entry) && section === "available" && (
                <span className="conn-mail-badge">Needs setup</span>
              )}
            </div>
            <p className="conn-row__subtitle">
              {section === "active" ? activeSubtitle : entry.tagline}
            </p>
          </div>

          <div className="conn-row__actions">
            {isRowBusy ? (
              <div className="conn-connecting" role="status">
                <span aria-hidden="true" className="conn-spinner" />
                <span>Connecting…</span>
                <button
                  className="text-button"
                  onClick={() => cancelConnectorAction(entry.id)}
                  type="button"
                >
                  Cancel
                </button>
              </div>
            ) : section === "active" ? (
              <>
                <span
                  className={
                    needsAttention
                      ? "conn-status-badge conn-status-badge--warn"
                      : "conn-status-badge conn-status-badge--ok"
                  }
                >
                  {needsAttention ? "Needs attention" : "Connected"}
                </span>

                {accountIdentity && (
                  <span className="conn-account-chip" title={accountIdentity}>
                    {accountIdentity}
                  </span>
                )}
                {isPromotedToCloud && (
                  <span
                    className="conn-account-chip"
                    title="Your phone and other computers can use this while this computer is off"
                  >
                    On your devices
                  </span>
                )}

                <button
                  className="conn-pill-btn"
                  onClick={() => setOpenDrawerId(isOpen ? null : entry.id)}
                  type="button"
                >
                  {isOpen ? "Done" : "Manage"}
                </button>

                <div className="conn-menu-wrap">
                  <button
                    aria-expanded={isMenuOpen}
                    aria-haspopup="menu"
                    aria-label={`More actions for ${entry.name}`}
                    className="conn-more-btn"
                    onClick={() => setOpenMenuId(isMenuOpen ? null : entry.id)}
                    type="button"
                  >
                    ···
                  </button>
                  {isMenuOpen && (
                    <div className="conn-menu" role="menu">
                      <button
                        className="conn-menu__item"
                        onClick={() => {
                          setOpenMenuId(null);
                          setOpenDrawerId(entry.id);
                        }}
                        role="menuitem"
                        type="button"
                      >
                        Details &amp; tools
                      </button>
                      {isDeployConfigured &&
                        (entry.id === "vercel" || entry.id === "netlify") && (
                          <button
                            className="conn-menu__item conn-menu__item--danger"
                            onClick={() =>
                              void removeDeployTarget(
                                entry.id === "vercel" ? "vercel" : "netlify",
                              )
                            }
                            role="menuitem"
                            type="button"
                          >
                            Remove deploy token
                          </button>
                        )}
                      {mcpServer && (
                        <button
                          className="conn-menu__item conn-menu__item--danger"
                          onClick={() =>
                            void removeMcpServer(mcpServer, entry.id)
                          }
                          role="menuitem"
                          type="button"
                        >
                          Disconnect MCP
                        </button>
                      )}
                      {entry.id === "microsoft" && msState?.connections[0] && (
                        <button
                          className="conn-menu__item conn-menu__item--danger"
                          onClick={() =>
                            void disconnectAccount(
                              "microsoft",
                              msState.connections[0]!.id,
                              "microsoft",
                            )
                          }
                          role="menuitem"
                          type="button"
                        >
                          Disconnect
                        </button>
                      )}
                      {account && provider && (
                        <button
                          className="conn-menu__item conn-menu__item--danger"
                          onClick={() =>
                            void disconnectAccount(
                              provider,
                              account.connectionId,
                              entry.id,
                            )
                          }
                          role="menuitem"
                          type="button"
                        >
                          Disconnect
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <span className="conn-account-chip">
                  {entry.kind === "mcp_stdio"
                    ? "Local setup"
                    : entry.kind === "mcp_remote_token"
                      ? entry.id === "salesforce"
                        ? "Org URL & token"
                        : "API token"
                      : entry.id === "asana" ||
                          entry.id === "slack" ||
                          entry.id === "hubspot" ||
                          entry.id === "figma" ||
                          entry.id === "canva" ||
                          entry.id === "vercel" ||
                          entry.id === "microsoft"
                        ? "Browser / admin approval"
                        : entry.id === "gmail" ||
                            entry.id === "google_calendar" ||
                            entry.id === "google_drive"
                          ? "Google review pending"
                          : "Browser sign-in"}
                </span>
                <button
                  className="conn-pill-btn"
                  onClick={handlePrimaryDisconnectedClick}
                  type="button"
                >
                  {isOpen ? "Close" : needsReconnect ? "Reconnect" : "Connect"}
                </button>
              </>
            )}
          </div>
        </div>

        {isOpen && account && entry.id === "github" && github && (
          <div className="conn-row__subpanel">
            <GitHubConnectorPanel
              account={account}
              attentionReason={
                needsAttention
                  ? describeGitHubAttention(github, account)
                  : undefined
              }
              github={github}
              isBusy={isRowBusy}
              onApproveRepo={approveGitHubRepo}
              onCopyDiagnosis={copyGitHubDiagnosis}
              onManageAccess={() =>
                void window.teyrin?.developer?.manageGitHubInstallation()
              }
              onSelectRepoChoice={setRepoChoice}
              repoChoice={repoChoice}
            />
          </div>
        )}

        {isOpen &&
          (entry.id === "google_drive" || entry.id === "google_calendar") &&
          account &&
          googleState &&
          googleState.resources.length > 0 && (
            <form
              className="conn-row__subpanel store-card__setup"
              onSubmit={(event) => void enableGoogleResource(event, entry.id)}
            >
              <select
                aria-label="Google resource"
                onChange={(event) => setGoogleChoice(event.target.value)}
                value={googleChoice}
              >
                <option value="">Choose a Google resource</option>
                {googleState.resources.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.displayName} ({r.resourceKind})
                  </option>
                ))}
              </select>
              <button
                className="primary-button"
                disabled={!googleChoice || isRowBusy}
                type="submit"
              >
                Enable
              </button>
            </form>
          )}

        {isOpen && isPersonalMailRow && meta?.personalMailDefaultProvider && (
          <div className="conn-row__subpanel">
            <PersonalMailDrawer
              microsoftSignIn={microsoftSignIn}
              accounts={rowMailAccounts}
              defaultProvider={meta.personalMailDefaultProvider}
              entry={entry}
              googleAccount={
                entry.id === "gmail" &&
                account &&
                account.lifecycle !== "revoked"
                  ? account
                  : undefined
              }
              googleError={entry.id === "gmail" ? googleError : null}
              googleOAuthStatus={
                entry.id === "gmail" ? googleOAuthStatus : null
              }
              isBusy={isRowBusy}
              onBusyChange={(next) =>
                setBusyConnectorId((current) =>
                  next ? entry.id : current === entry.id ? null : current,
                )
              }
              onClose={() => setOpenDrawerId(null)}
              onGoogleConnect={
                entry.id === "gmail"
                  ? () => connectBuiltIn("google", "gmail")
                  : undefined
              }
              onGoogleDisconnect={
                entry.id === "gmail"
                  ? (connectionId) =>
                      disconnectAccount("google", connectionId, "gmail")
                  : undefined
              }
              onGoogleOAuthSaved={setGoogleOAuthStatus}
              onRefresh={refreshAll}
              onStatusMessage={setStatus}
            />
            {isConnected && (
              <div className="conn-tools-subwrap">
                <ConnectedToolsPanel
                  connectorId={entry.id}
                  connectorName={entry.name}
                />
              </div>
            )}
          </div>
        )}

        {isOpen && isCalendarRow && (
          <div className="conn-row__subpanel">
            <CalendarAccountDrawer
              calendars={rowCalendars}
              defaultProvider={
                entry.id === "google_calendar" ? "google_ics" : "icloud"
              }
              entryName={entry.name}
              googleAccount={
                entry.id === "google_calendar" &&
                account &&
                account.lifecycle !== "revoked"
                  ? account
                  : undefined
              }
              isBusy={isRowBusy}
              onBusyChange={(next) =>
                setBusyConnectorId((current) =>
                  next ? entry.id : current === entry.id ? null : current,
                )
              }
              onClose={() => setOpenDrawerId(null)}
              googleError={entry.id === "google_calendar" ? googleError : null}
              googleNeedsSetup={extendedGoogleStatus?.readyForSignIn === false}
              onGoogleConnect={
                entry.id === "google_calendar"
                  ? async () => {
                      if (extendedGoogleStatus?.readyForSignIn === false) {
                        setGoogleError(null);
                        setSearch("");
                        setFilter("all");
                        setOpenDrawerId("google_drive");
                        requestAnimationFrame(() =>
                          document
                            .querySelector('[data-connector-id="google_drive"]')
                            ?.scrollIntoView({ block: "nearest" }),
                        );
                        return;
                      }
                      await connectBuiltIn("google", "google_calendar");
                    }
                  : undefined
              }
              onGoogleDisconnect={
                entry.id === "google_calendar"
                  ? (connectionId) =>
                      disconnectAccount(
                        "google",
                        connectionId,
                        "google_calendar",
                      )
                  : undefined
              }
              onRefresh={refreshAll}
              onStatusMessage={setStatus}
            />
            {isConnected && (
              <div className="conn-tools-subwrap">
                <ConnectedToolsPanel
                  connectorId={entry.id}
                  connectorName={entry.name}
                />
              </div>
            )}
          </div>
        )}

        {isOpen && !isPersonalMailRow && !isCalendarRow && (
          <div className="conn-row__subpanel">
            <ConnectorSetupDrawer
              deployStatus={deployStatus}
              entry={entry}
              googleError={googleError}
              googleOAuthStatus={googleOAuthStatus}
              isBusy={isRowBusy}
              isConnected={isConnected}
              mcpServer={mcpServer}
              msConfigured={isMsConfigured}
              msPending={Boolean(msState?.authorisationPending)}
              msError={msError}
              msOAuthStatus={msOAuthStatus}
              onBusyChange={(next) =>
                setBusyConnectorId((current) =>
                  next ? entry.id : current === entry.id ? null : current,
                )
              }
              onClose={() => setOpenDrawerId(null)}
              onDeployStatusChanged={setDeployStatus}
              onGoogleConnect={() => connectBuiltIn("google", entry.id)}
              onGoogleOAuthSaved={setGoogleOAuthStatus}
              onMicrosoftConnect={() =>
                connectBuiltIn("microsoft", "microsoft")
              }
              onMicrosoftOAuthChanged={setMsOAuthStatus}
              onRefresh={refreshAll}
              onStatusMessage={setStatus}
            />
          </div>
        )}

        {isOpen && isConnected && cloudPromotionTarget && (
          <div className="conn-row__subpanel">
            <CloudConnectorOptInSwitch
              cloudState={cloudConnectorsState}
              onCloudStateChanged={setCloudConnectorsState}
              onStatusMessage={setStatus}
              target={cloudPromotionTarget}
            />
          </div>
        )}
      </article>
    );
  }

  async function handleToggleClaudeCliMcp(nextEnabled: boolean) {
    const bridge = getClaudeCliMcpBridge();
    if (!bridge?.setClaudeCliMcp) {
      setClaudeCliMcpError(
        "Local Claude CLI connector settings are unavailable in this build.",
      );
      return;
    }
    setClaudeCliMcpBusy(true);
    setClaudeCliMcpError(null);
    setStatus(null);
    try {
      const updated = await bridge.setClaudeCliMcp(nextEnabled);
      setClaudeCliMcp({
        cliInstalled: Boolean(updated.cliInstalled),
        complianceNotice:
          updated.complianceNotice?.trim() || DEFAULT_CLAUDE_CLI_MCP_NOTICE,
        connectors: Array.isArray(updated.connectors) ? updated.connectors : [],
        enabled: Boolean(updated.enabled),
        ...(typeof updated.error === "string" && updated.error.trim()
          ? { error: updated.error.trim() }
          : {}),
      });
      setStatus(
        updated.enabled
          ? "Local Claude CLI connectors enabled for interactive personal use."
          : "Local Claude CLI connectors disabled.",
      );
    } catch (error) {
      setClaudeCliMcpError(
        errorMessage(
          error,
          "Could not update local Claude CLI connector access.",
        ),
      );
    } finally {
      setClaudeCliMcpBusy(false);
    }
  }

  async function reconnectCustom(server: McpServerView) {
    const connect = window.teyrin?.mcp?.connectOAuth;
    if (!connect) {
      setStatus("Browser sign-in is unavailable.");
      return;
    }
    const rowId = "custom-mcp:" + server.id;
    setBusyConnectorId(rowId);
    try {
      const result = await connect({ name: server.name, url: server.target });
      await refreshAll(false);
      setStatus(
        result.connected
          ? "Connected."
          : "Signed in, but the tools are not ready. Test the connection again.",
      );
    } catch (error) {
      setStatus(errorMessage(error, "Could not reconnect."));
    } finally {
      setBusyConnectorId((value) => (value === rowId ? null : value));
    }
  }

  async function toggleCustomMcpServer(server: McpServerView) {
    const mcp = window.teyrin?.mcp;
    if (!mcp?.setEnabled) return;
    const rowId = `custom-mcp:${server.id}`;
    setBusyConnectorId(rowId);
    setStatus(null);
    try {
      await mcp.setEnabled(server.id, !server.enabled);
      await refreshAll(false);
      setStatus(`${server.name} ${server.enabled ? "paused" : "enabled"}.`);
    } catch (error) {
      setStatus(errorMessage(error, `Could not update ${server.name}.`));
    } finally {
      setBusyConnectorId((current) => (current === rowId ? null : current));
    }
  }

  function renderCustomMcpRow(server: McpServerView) {
    const rowId = `custom-mcp:${server.id}`;
    const isOpen = openDrawerId === rowId;
    const isRowBusy = busyConnectorId === rowId;
    const hostLabel = formatMcpHost(server.target);
    const toolCountPart =
      server.tools.length > 0 ? ` · ${server.tools.length} tools` : "";
    const dotTone = server.status !== "ready" ? "warn" : "ok";
    const customCloudTarget =
      server.enabled && server.transport === "http"
        ? resolveCloudPromotionTarget({
            entryId: rowId,
            entryName: server.name,
            mcpServer: server,
          })
        : undefined;
    const isCustomPromotedToCloud = Boolean(
      customCloudTarget &&
      cloudConnectorsState?.connectors.some(
        (c) => c.connectorId === customCloudTarget.connectorId && c.enabled,
      ),
    );

    return (
      <article
        className={isOpen ? "conn-row conn-row--open" : "conn-row"}
        data-connector-id={rowId}
        key={server.id}
      >
        <div className="conn-row__main">
          <div className="conn-row__logo conn-row__logo--custom">
            <Icon name="plug" />
          </div>
          <div
            className="conn-row__copy conn-row__copy--clickable"
            onClick={() => setOpenDrawerId(isOpen ? null : rowId)}
          >
            <div className="conn-row__title-line">
              <strong className="conn-row__name">{server.name}</strong>
              {server.enabled && (
                <span
                  aria-label={
                    server.status !== "ready" ? "Needs attention" : "Connected"
                  }
                  className={`conn-dot conn-dot--${dotTone}`}
                  title={
                    server.status !== "ready"
                      ? (server.error ?? "Needs attention")
                      : "Connected"
                  }
                />
              )}
            </div>
            <p className="conn-row__subtitle">
              Custom connector · {hostLabel}
              {toolCountPart}
            </p>
          </div>
          <div className="conn-row__actions">
            {server.enabled && (
              <span
                className={
                  server.status !== "ready"
                    ? "conn-status-badge conn-status-badge--warn"
                    : "conn-status-badge conn-status-badge--ok"
                }
              >
                {server.status !== "ready" ? "Needs attention" : "Connected"}
              </span>
            )}
            {isCustomPromotedToCloud && (
              <span
                className="conn-account-chip"
                title="Your phone and other computers can use this while this computer is off"
              >
                On your devices
              </span>
            )}
            <button
              className="conn-pill-btn"
              disabled={isRowBusy}
              onClick={() => setOpenDrawerId(isOpen ? null : rowId)}
              type="button"
            >
              {isOpen ? "Done" : server.enabled ? "Manage" : "Connect"}
            </button>
          </div>
        </div>
        {isOpen && (
          <div className="conn-row__subpanel">
            <div className="conn-drawer">
              <div className="conn-drawer__status-row">
                <span className="conn-drawer__hint">
                  {server.transport === "http" ? "Remote URL" : "Local command"}
                  : <code>{server.target}</code>
                </span>
                <span className={`mcp-status mcp-status-${server.status}`}>
                  {server.status}
                </span>
              </div>
              {server.error && (
                <div className="conn-alert conn-alert--danger" role="alert">
                  {server.error}
                </div>
              )}
              {server.status === "needs_reauth" &&
                server.transport === "http" && (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={isRowBusy}
                    onClick={() => void reconnectCustom(server)}
                  >
                    Sign in again
                  </button>
                )}
              <ConnectedToolsPanel
                connectorId={rowId}
                connectorName={server.name}
                mcpServer={server}
              />
              {customCloudTarget && (
                <CloudConnectorOptInSwitch
                  cloudState={cloudConnectorsState}
                  onCloudStateChanged={setCloudConnectorsState}
                  onStatusMessage={setStatus}
                  target={customCloudTarget}
                />
              )}
              <div className="conn-drawer__actions">
                <button
                  className="secondary-button"
                  disabled={isRowBusy}
                  onClick={() => void toggleCustomMcpServer(server)}
                  type="button"
                >
                  {server.enabled ? "Pause connector" : "Enable connector"}
                </button>
                <button
                  className="text-button danger-button"
                  disabled={isRowBusy}
                  onClick={() => void removeMcpServer(server, rowId)}
                  type="button"
                >
                  Remove
                </button>
              </div>
            </div>
          </div>
        )}
      </article>
    );
  }

  return (
    <div className="settings-stack conn-directory">
      <header className="settings-head">
        <div>
          <h2>Connections</h2>
          {initialLoading ? (
            <p aria-busy="true" data-testid="connected-count">
              Checking connections…
            </p>
          ) : (
            <p data-testid="connected-count">
              {connectedCount > 0
                ? `${connectedCount} connected`
                : "Let Teyrin work with your email, calendar, files and apps."}
              {backgroundRefreshing && !refreshing && (
                <span
                  aria-live="polite"
                  className="conn-refresh-indicator"
                  data-testid="connections-refreshing"
                  role="status"
                >
                  <span aria-hidden="true" className="conn-spinner" />
                  <span>Refreshing…</span>
                </span>
              )}
            </p>
          )}
        </div>
        <div
          className="conn-header-actions"
          style={{ display: "flex", gap: "8px", alignItems: "center" }}
        >
          <button
            className="conn-pill-btn"
            onClick={() => {
              setPrefillConnector(null);
              setCustomConnectorOpen(true);
            }}
            type="button"
          >
            Add your own
          </button>
          <Menu
            items={[
              {
                hint: "Any app with an MCP address",
                icon: "plus",
                label: "Add your own",
                onSelect: () => {
                  setPrefillConnector(null);
                  setCustomConnectorOpen(true);
                },
              },
              {
                disabled: refreshing,
                icon: "refresh",
                label: refreshing ? "Checking…" : "Check again",
                onSelect: () => void refreshAll(true),
              },
            ]}
            label="More for connections"
          />
        </div>
      </header>

      {customConnectorOpen && (
        <CustomConnectorDrawer
          key={prefillConnector?.url ?? "custom"}
          preset={prefillConnector}
          onAdded={async () => {
            await refreshAll(false);
          }}
          onClose={() => {
            setCustomConnectorOpen(false);
            setPrefillConnector(null);
          }}
          onStatusMessage={setStatus}
        />
      )}

      <div className="conn-toolbar">
        <label className="conn-search">
          <Icon name="search" />
          <span className="sr-only">Filter apps</span>
          <input
            aria-label="Filter apps"
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Filter apps"
            type="search"
            value={search}
          />
        </label>
        <div
          aria-label="Filter connections by category"
          className="conn-segmented"
          role="group"
        >
          {DIRECTORY_FILTERS.map((pill) => (
            <button
              aria-pressed={filter === pill.id}
              className={
                filter === pill.id
                  ? "conn-segment conn-segment--active"
                  : "conn-segment"
              }
              key={pill.id}
              onClick={() => setFilter(pill.id)}
              type="button"
            >
              {pill.label}
            </button>
          ))}
        </div>
      </div>

      {deviceCode && (
        <p className="memory-feedback" role="status">
          Enter code <strong>{deviceCode.userCode}</strong> in your browser to
          finish signing in.
        </p>
      )}
      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}

      {initialLoading ? (
        <div
          aria-busy="true"
          aria-label="Checking connections"
          className="conn-skeleton-list"
          role="status"
        >
          {[0, 1, 2, 3].map((idx) => (
            <div className="conn-skeleton-row" key={idx}>
              <span className="conn-skeleton-logo" />
              <div className="conn-skeleton-copy">
                <span className="conn-skeleton-bar conn-skeleton-bar--title" />
                <span className="conn-skeleton-bar conn-skeleton-bar--sub" />
              </div>
              <span className="conn-skeleton-bar conn-skeleton-bar--btn" />
            </div>
          ))}
        </div>
      ) : visibleEntries.length === 0 &&
        visibleCustomMcpServers.length === 0 ? (
        <div className="empty-state">
          <strong>No matching connections</strong>
          <p className="route-copy">
            Try clearing your filter, or connect any compatible MCP server by
            its address.
          </p>
          <button
            className="conn-pill-btn"
            onClick={() => {
              setPrefillConnector(null);
              setCustomConnectorOpen(true);
            }}
            type="button"
          >
            Add custom MCP server
          </button>
        </div>
      ) : (
        <div className="conn-sections">
          {(activeEntries.length > 0 || activeCustomMcpServers.length > 0) && (
            <section aria-label="Active connections" className="conn-section">
              <div className="conn-section__label">Connected</div>
              <ShareAllConnectionsSwitch
                cloudState={cloudConnectorsState}
                onChanged={refreshAll}
                onStatusMessage={setStatus}
              />
              <div className="conn-list">
                {activeCustomMcpServers.map((server) =>
                  renderCustomMcpRow(server),
                )}
                {activeEntries.map((item) =>
                  renderConnectorRow(item, "active"),
                )}
              </div>
            </section>
          )}

          {(primaryAvailableEntries.length > 0 ||
            availableCustomMcpServers.length > 0) && (
            <section
              aria-label="Available connections"
              className="conn-section"
            >
              <div className="conn-section__label">Add a connection</div>
              {availableCustomMcpServers.length > 0 && (
                <div className="conn-list">
                  {availableCustomMcpServers.map((server) =>
                    renderCustomMcpRow(server),
                  )}
                </div>
              )}
              {groupAvailableEntries(
                primaryAvailableEntries,
                filter === "all" && !q,
              ).map((group) => (
                <div className="conn-group" key={group.id}>
                  {group.label && (
                    <h3 className="conn-group__label">{group.label}</h3>
                  )}
                  <div className="conn-list conn-list--grid">
                    {group.items.map((item) =>
                      renderConnectorRow(item, "available"),
                    )}
                  </div>
                </div>
              ))}
            </section>
          )}

          {customAppAvailableEntries.length > 0 && (
            <details
              className="conn-custom-apps"
              onToggle={(event) =>
                setCustomAppsExpanded(event.currentTarget.open)
              }
              open={customAppsExpanded || Boolean(q)}
            >
              <summary className="conn-custom-apps__summary">
                <span>More that take some setting up</span>
              </summary>
              <p className="conn-custom-apps__note route-copy">
                These have no one-click sign-in yet. You need your own app
                details or an access token from the company.
              </p>
              <div className="conn-list">
                {customAppAvailableEntries.map((item) =>
                  renderConnectorRow(item, "available"),
                )}
              </div>
            </details>
          )}
        </div>
      )}

      <details
        className="more-options"
        data-testid="connections-developer"
        open={developerOpen || undefined}
      >
        <summary>For developers</summary>
        <div className="settings-stack">
          <section
            aria-label="Official MCP Registry"
            className="conn-registry-panel"
          >
            <button
              aria-controls="conn-mcp-registry-body"
              aria-expanded={registryOpen}
              className="conn-registry-panel__toggle"
              data-testid="toggle-mcp-registry"
              onClick={handleToggleRegistry}
              type="button"
            >
              <span className="conn-registry-panel__title-group">
                <strong>Find more connections</strong>
                <span className="conn-registry-panel__subtitle">
                  Search the public list of apps that work this way
                </span>
              </span>
              <span className="pill">{registryOpen ? "Hide" : "Browse"}</span>
            </button>

            {registryOpen && (
              <div
                className="conn-registry-panel__body"
                id="conn-mcp-registry-body"
              >
                <form
                  className="conn-registry-search"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void loadMcpRegistry(registryQuery, false);
                  }}
                >
                  <input
                    aria-label="Search official MCP Registry"
                    onChange={(event) => setRegistryQuery(event.target.value)}
                    placeholder="Search official MCP Registry (e.g. Linear, docs, GitHub)…"
                    type="search"
                    value={registryQuery}
                  />
                  <button
                    className="secondary-button"
                    disabled={registryLoading}
                    type="submit"
                  >
                    {registryLoading ? "Searching…" : "Search"}
                  </button>
                  <button
                    className="text-button"
                    disabled={registryLoading}
                    onClick={() => void loadMcpRegistry(registryQuery, true)}
                    type="button"
                  >
                    Refresh registry
                  </button>
                </form>

                <p className="conn-registry-note">
                  Only remote HTTPS MCP endpoints are listed (unpinned local{" "}
                  <code>npx -y</code> commands are filtered out). Unverified
                  community servers are labeled so you can review them before
                  connecting.
                </p>

                {(registryError || registryResult?.error) && (
                  <div className="conn-alert conn-alert--warning" role="status">
                    {registryError ?? registryResult?.error}
                  </div>
                )}

                {registryLoading && !registryResult ? (
                  <div className="conn-connecting" role="status">
                    <span aria-hidden="true" className="conn-spinner" />
                    <span>Loading official MCP Registry…</span>
                  </div>
                ) : registryResult && registryResult.servers.length === 0 ? (
                  <p className="conn-drawer__hint">
                    No installable HTTPS remote MCP servers matched your search.
                  </p>
                ) : registryResult ? (
                  <ul className="conn-registry-list">
                    {registryResult.servers.map((server) => {
                      const alreadyConnected = connectedMcpEndpointKeys.has(
                        normalizeUrlForMatch(server.endpointUrl),
                      );
                      return (
                        <li
                          className="conn-registry-item"
                          data-registry-server-id={server.id}
                          key={server.id}
                        >
                          <div className="conn-registry-item__main">
                            <div className="conn-registry-item__head">
                              <strong className="conn-registry-item__name">
                                {server.name}
                              </strong>
                              {server.version && (
                                <span className="conn-mail-badge">
                                  v{server.version}
                                </span>
                              )}
                              <span
                                className={
                                  server.verifiedByTeyrin
                                    ? "conn-registry-badge conn-registry-badge--verified"
                                    : "conn-registry-badge conn-registry-badge--unverified"
                                }
                              >
                                {server.verifiedByTeyrin
                                  ? "Verified by Teyrin"
                                  : "Unverified community server"}
                              </span>
                            </div>
                            <p className="conn-registry-item__desc">
                              {server.description}
                            </p>
                            <code className="conn-registry-item__url">
                              {server.endpointUrl}
                            </code>
                          </div>
                          <div className="conn-registry-item__actions">
                            {alreadyConnected ? (
                              <span className="conn-status-badge conn-status-badge--ok">
                                Connected
                              </span>
                            ) : (
                              <button
                                className="conn-pill-btn"
                                onClick={() =>
                                  openPrefilledCustomConnector(server)
                                }
                                type="button"
                              >
                                Add custom connector
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            )}
          </section>

          <section
            aria-labelledby="claude-cli-mcp-heading"
            className="conn-claude-cli-card"
            data-testid="claude-cli-mcp-card"
          >
            <div className="conn-claude-cli-card__head">
              <div className="conn-claude-cli-card__title-group">
                <div className="conn-claude-cli-card__title-line">
                  <h3 id="claude-cli-mcp-heading">
                    Connections from Claude Code
                  </h3>
                  <span
                    className={
                      claudeCliMcp.enabled
                        ? "conn-status-badge conn-status-badge--ok"
                        : "pill"
                    }
                  >
                    {claudeCliMcp.enabled ? "Enabled" : "Off by default"}
                  </span>
                </div>
                <p className="conn-claude-cli-card__sub">
                  Use what you already set up in Claude Code on {THIS_COMPUTER}{" "}
                  — available in both Chat and Code modes whenever you use
                  Claude Code inside Teyrin. Other models (such as Mistral or
                  Gemini) use Teyrin&apos;s direct connections or open project
                  folders.
                </p>
              </div>
              <label
                className={
                  claudeCliMcp.cliInstalled
                    ? "conn-claude-cli-toggle"
                    : "conn-claude-cli-toggle conn-claude-cli-toggle--disabled"
                }
                htmlFor="claude-cli-mcp-toggle"
              >
                <input
                  aria-checked={claudeCliMcp.enabled}
                  checked={claudeCliMcp.enabled}
                  className="conn-claude-cli-toggle__input"
                  disabled={!claudeCliMcp.cliInstalled || claudeCliMcpBusy}
                  id="claude-cli-mcp-toggle"
                  onChange={(event) =>
                    void handleToggleClaudeCliMcp(event.target.checked)
                  }
                  role="switch"
                  type="checkbox"
                />
                <span
                  aria-hidden="true"
                  className="conn-claude-cli-toggle__track"
                >
                  <span className="conn-claude-cli-toggle__thumb" />
                </span>
                <span className="conn-claude-cli-toggle__label">
                  Use them in Teyrin
                </span>
              </label>
            </div>

            <div
              className="conn-claude-cli-card__notice"
              data-testid="claude-cli-mcp-notice"
              role="note"
            >
              <Icon
                className="conn-claude-cli-card__notice-icon"
                name="shield"
              />
              <p>
                {claudeCliMcp.complianceNotice || DEFAULT_CLAUDE_CLI_MCP_NOTICE}
              </p>
            </div>

            {(claudeCliMcpError ?? claudeCliMcp.error) && (
              <div className="conn-alert conn-alert--danger" role="alert">
                {claudeCliMcpError ?? claudeCliMcp.error}
              </div>
            )}

            {!claudeCliMcp.cliInstalled ? (
              <p
                className="conn-drawer__hint"
                data-testid="claude-cli-mcp-not-installed"
              >
                Install Claude Code CLI locally to use this option.
              </p>
            ) : claudeCliMcp.connectors.length > 0 ? (
              <div className="conn-claude-cli-card__connectors">
                <div className="conn-claude-cli-card__list-head">
                  <span>
                    Reported by local <code>claude mcp list</code> (
                    {claudeCliMcp.connectors.length})
                  </span>
                  {!claudeCliMcp.enabled && (
                    <span className="conn-claude-cli-card__paused-note">
                      Turn on the toggle above to use these in Teyrin
                    </span>
                  )}
                </div>
                <ul
                  aria-label="Local Claude CLI connectors"
                  className="conn-claude-cli-list"
                  data-testid="claude-cli-mcp-list"
                >
                  {claudeCliMcp.connectors.map((connector) => {
                    const tone = claudeConnectorStatusTone(connector.status);
                    const badgeClass =
                      tone === "ok"
                        ? "conn-status-badge conn-status-badge--ok"
                        : tone === "warn"
                          ? "conn-status-badge conn-status-badge--warn"
                          : "conn-mail-badge";
                    return (
                      <li
                        className="conn-claude-cli-item"
                        key={`${connector.name}:${connector.transport ?? ""}`}
                      >
                        <div className="conn-claude-cli-item__main">
                          <strong className="conn-claude-cli-item__name">
                            {connector.name}
                          </strong>
                          {connector.transport && (
                            <span className="conn-mail-badge">
                              {connector.transport}
                            </span>
                          )}
                        </div>
                        <span className={badgeClass}>{connector.status}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : (
              <p
                className="conn-drawer__hint"
                data-testid="claude-cli-mcp-empty"
              >
                {claudeCliMcp.enabled
                  ? "No connectors were reported by local claude mcp list yet. Add an MCP server in Claude Code CLI and refresh."
                  : "Claude Code CLI is installed. Turn on the toggle above to check and use local Claude CLI connectors."}
              </p>
            )}
          </section>
          {developerContent}
        </div>
      </details>
    </div>
  );
}
