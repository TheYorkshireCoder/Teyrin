import { useEffect, useState } from "react";
import type { FormEvent } from "react";

import { parseEnvNames } from "../../mcp-settings";
import { openSafeExternalUrl } from "../../services/use-chat-helpers";
import { errorMessage } from "../../types/app";
import { SECURE_STORAGE } from "../../utils/platform-copy";
import type { ExtendedConnectorEntry } from "./connections-settings-helpers";
import { nativeConnectorTools } from "./native-connector-tools";

export interface DeployTargetStatusView {
  readonly netlify: {
    readonly configured: boolean;
    readonly updatedAt?: string;
  };
  readonly vercel: {
    readonly configured: boolean;
    readonly teamId?: string;
    readonly updatedAt?: string;
  };
}

export type DeployTargetSaveInput =
  | {
      readonly provider: "vercel";
      readonly teamId?: string;
    }
  | {
      readonly provider: "netlify";
    };

export interface DeployTargetsBridge {
  readonly remove: (
    provider: "netlify" | "vercel",
  ) => Promise<DeployTargetStatusView>;
  readonly save: (
    input: DeployTargetSaveInput,
  ) => Promise<DeployTargetStatusView>;
  readonly status: () => Promise<DeployTargetStatusView>;
}

export function getDeployTargetsBridge(): DeployTargetsBridge | undefined {
  const teyrin = window.teyrin as
    { readonly deployTargets?: DeployTargetsBridge } | undefined;
  return teyrin?.deployTargets;
}

interface GoogleOAuthExtendedStatus extends GoogleOAuthConfigStatusView {
  readonly includedServices?: readonly string[];
  readonly readyForSignIn?: boolean;
  readonly setupGuidance?: string;
  readonly testingModeNotice?: string;
}

export interface ConnectorToolDetailItem {
  readonly alwaysAsk: boolean;
  readonly description: string;
  readonly destructiveHint?: boolean;
  readonly effectClass?: string;
  readonly enabled?: boolean;
  readonly mode: "read" | "write";
  readonly name: string;
  readonly serverToolName?: string;
}

interface RawMcpToolDetailView {
  readonly alwaysAsk?: boolean;
  readonly description?: string;
  readonly destructiveHint?: boolean;
  readonly effectClass?: string;
  readonly enabled?: boolean;
  readonly name: string;
  readonly readOnlyClaim?: boolean;
  readonly serverToolName?: string;
}

interface McpAutoReadOnlyRunView {
  readonly definitionDigest: string;
  readonly ranAt: string;
  readonly serverId: string;
  readonly serverName: string;
  readonly toolName: string;
}

interface OptionalToolDetailBridges {
  readonly mcp?: {
    readonly listAutoReadOnlyRuns?: (
      serverId?: string,
    ) => Promise<readonly McpAutoReadOnlyRunView[]>;
    readonly listToolDetails?: (
      serverId: string,
    ) => Promise<readonly RawMcpToolDetailView[]>;
  };
  readonly toolApprovals?: {
    readonly alwaysAllowed?: () => Promise<readonly string[]>;
    readonly askAgain?: (toolName: string) => Promise<readonly string[]>;
    readonly setAlwaysAllow?: (
      toolName: string,
      enabled: boolean,
    ) => Promise<readonly string[]>;
  };
}

const READ_PREFIX_PATTERN =
  /(?:^|[._-])(get|list|read|search|find|query|lookup|inspect|fetch|view|check|describe|status|free_slots)(?:$|[._-])/iu;

function inferToolMode(
  name: string,
  readOnlyClaim?: boolean,
  effectClass?: string,
): "read" | "write" {
  if (readOnlyClaim === true) return "read";
  if (effectClass === "read" || effectClass === "readonly") return "read";
  if (
    effectClass === "write" ||
    effectClass === "external" ||
    effectClass === "network"
  ) {
    return "write";
  }
  return READ_PREFIX_PATTERN.test(name) ? "read" : "write";
}

export interface ConnectedToolsPanelProps {
  readonly connectorId: string;
  readonly connectorName: string;
  readonly mcpServer?: McpServerView;
}

export function ConnectedToolsPanel({
  connectorId,
  connectorName,
  mcpServer,
}: ConnectedToolsPanelProps) {
  const [tools, setTools] = useState<readonly ConnectorToolDetailItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [togglingTool, setTogglingTool] = useState<string | null>(null);
  const [toolNotice, setToolNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function loadTools() {
      setLoading(true);
      setToolNotice(null);
      try {
        const bridges = window.teyrin as OptionalToolDetailBridges | undefined;
        const alwaysAllowedList =
          (await bridges?.toolApprovals?.alwaysAllowed?.().catch(() => [])) ??
          [];
        const alwaysAllowedSet = new Set(alwaysAllowedList);

        if (mcpServer) {
          const remoteDetails = await bridges?.mcp
            ?.listToolDetails?.(mcpServer.id)
            .catch(() => undefined);

          if (!active) return;

          if (remoteDetails && remoteDetails.length > 0) {
            setTools(
              remoteDetails.map((item) => {
                const mode = inferToolMode(
                  item.serverToolName ?? item.name,
                  item.readOnlyClaim,
                  item.effectClass,
                );
                return {
                  alwaysAsk:
                    typeof item.alwaysAsk === "boolean"
                      ? item.alwaysAsk
                      : !alwaysAllowedSet.has(item.name),
                  description:
                    item.description?.trim() ||
                    (mode === "read"
                      ? "Reads information from this connected service."
                      : "Makes a change or sends data on this connected service."),
                  destructiveHint: item.destructiveHint,
                  effectClass: item.effectClass,
                  enabled: item.enabled ?? mcpServer.enabled,
                  mode,
                  name: item.name,
                  serverToolName: item.serverToolName ?? item.name,
                };
              }),
            );
            return;
          }

          if (mcpServer.tools.length > 0) {
            setTools(
              mcpServer.tools.map((toolName) => {
                const mode = inferToolMode(toolName);
                return {
                  alwaysAsk: !alwaysAllowedSet.has(toolName),
                  description:
                    mode === "read"
                      ? "Reads data from this connected tool."
                      : "Performs a write or external action.",
                  enabled: mcpServer.enabled,
                  mode,
                  name: toolName,
                  serverToolName: toolName,
                };
              }),
            );
            return;
          }
        }

        const nativeList = nativeConnectorTools[connectorId] ?? [];
        if (!active) return;
        setTools(
          nativeList.map((item) => ({
            alwaysAsk: !alwaysAllowedSet.has(item.name),
            description: item.description,
            enabled: true,
            mode: item.mode,
            name: item.name,
            serverToolName: item.name,
          })),
        );
      } finally {
        if (active) setLoading(false);
      }
    }
    void loadTools();
    return () => {
      active = false;
    };
  }, [connectorId, mcpServer]);

  async function handleToggleAlwaysAsk(
    tool: ConnectorToolDetailItem,
    nextAlwaysAsk: boolean,
  ) {
    const bridges = window.teyrin as OptionalToolDetailBridges | undefined;
    setTogglingTool(tool.name);
    setToolNotice(null);
    try {
      if (nextAlwaysAsk) {
        await bridges?.toolApprovals?.askAgain?.(tool.name);
        setTools((prev) =>
          prev.map((item) =>
            item.name === tool.name ? { ...item, alwaysAsk: true } : item,
          ),
        );
        setToolNotice(
          `Teyrin will always ask before running ${tool.serverToolName ?? tool.name}.`,
        );
      } else if (bridges?.toolApprovals?.setAlwaysAllow) {
        await bridges.toolApprovals.setAlwaysAllow(tool.name, true);
        setTools((prev) =>
          prev.map((item) =>
            item.name === tool.name ? { ...item, alwaysAsk: false } : item,
          ),
        );
        setToolNotice(
          `${tool.serverToolName ?? tool.name} set to run automatically.`,
        );
      } else {
        setToolNotice(
          `For safety, "${tool.serverToolName ?? tool.name}" stays on "Always ask" until you choose "Always allow" on its approval prompt.`,
        );
      }
    } catch (error) {
      setToolNotice(
        errorMessage(error, "Could not update approval preference."),
      );
    } finally {
      setTogglingTool(null);
    }
  }

  const [allowReadOnly, setAllowReadOnly] = useState(
    mcpServer?.allowReadOnlyWithoutAsking === true,
  );
  const [togglingReadOnly, setTogglingReadOnly] = useState(false);
  const [autoReadOnlyRuns, setAutoReadOnlyRuns] = useState<
    readonly McpAutoReadOnlyRunView[]
  >([]);

  useEffect(() => {
    setAllowReadOnly(mcpServer?.allowReadOnlyWithoutAsking === true);
    if (!mcpServer) {
      setAutoReadOnlyRuns([]);
      return;
    }
    let active = true;
    const bridges = window.teyrin as OptionalToolDetailBridges | undefined;
    void bridges?.mcp
      ?.listAutoReadOnlyRuns?.(mcpServer.id)
      .then((runs) => {
        if (active && Array.isArray(runs)) setAutoReadOnlyRuns(runs);
      })
      .catch(() => {
        if (active) setAutoReadOnlyRuns([]);
      });
    return () => {
      active = false;
    };
  }, [mcpServer?.allowReadOnlyWithoutAsking, mcpServer?.id]);

  async function handleToggleAllowReadOnly(nextAllow: boolean) {
    if (!mcpServer) return;
    setTogglingReadOnly(true);
    setToolNotice(null);
    try {
      await window.teyrin?.mcp?.setAllowReadOnly?.(mcpServer.id, nextAllow);
      setAllowReadOnly(nextAllow);
      setTools((prev) =>
        prev.map((item) =>
          item.mode === "read" && !item.destructiveHint
            ? { ...item, alwaysAsk: !nextAllow }
            : item,
        ),
      );
      setToolNotice(
        nextAllow
          ? `Read-only tools for ${connectorName} can now run without asking. Changes, deletions, and payments always ask.`
          : `All ${connectorName} tools will ask for your approval first.`,
      );
    } catch (error) {
      setToolNotice(
        errorMessage(error, "Could not update read-only approval setting."),
      );
    } finally {
      setTogglingReadOnly(false);
    }
  }

  return (
    <div
      aria-label={`${connectorName} tools and permissions`}
      className="conn-tools-panel"
      role="region"
    >
      <div className="conn-tools-panel__head">
        <strong className="conn-mail-section-title">
          Connected tools ({tools.length}
          {tools.length > 24 ? " · up to 24 most relevant loaded per chat" : ""}
          )
        </strong>
        <span className="conn-drawer__hint">
          {mcpServer
            ? "Every MCP tool asks for your approval by default. Turn on the option below if you want read-only lookups to run without asking."
            : "Read tools run automatically. Write actions wait for your approval unless allowed."}
        </span>
      </div>

      {mcpServer && (
        <label
          className="conn-tool-toggle"
          style={{ marginBottom: "8px", display: "inline-flex", gap: "8px" }}
        >
          <input
            checked={allowReadOnly}
            disabled={togglingReadOnly}
            onChange={(event) =>
              void handleToggleAllowReadOnly(event.target.checked)
            }
            type="checkbox"
          />
          <span>
            Allow read-only tools without asking (changes, deletions &amp;
            payments still ask)
          </span>
        </label>
      )}

      {mcpServer && (
        <details
          style={{
            marginBottom: "8px",
            fontSize: "0.84rem",
          }}
        >
          <summary style={{ cursor: "pointer" }}>
            Recent automatic read-only runs ({autoReadOnlyRuns.length})
          </summary>
          {autoReadOnlyRuns.length === 0 ? (
            <p className="conn-drawer__hint" style={{ margin: "6px 0 0" }}>
              No tools on this connector have run without asking in this
              session.
            </p>
          ) : (
            <ul
              style={{
                margin: "6px 0 0 1.1rem",
                padding: 0,
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              }}
            >
              {autoReadOnlyRuns.slice(0, 20).map((run, idx) => (
                <li key={`${run.toolName}-${run.ranAt}-${idx}`}>
                  <code>{run.toolName}</code> —{" "}
                  {new Date(run.ranAt).toLocaleString()}
                </li>
              ))}
            </ul>
          )}
        </details>
      )}

      {toolNotice && (
        <p className="memory-feedback" role="status">
          {toolNotice}
        </p>
      )}

      {loading ? (
        <p className="conn-drawer__hint">Loading tool details…</p>
      ) : tools.length === 0 ? (
        <p className="conn-drawer__hint">
          No tools reported yet. Click Refresh or Test connection to discover
          available tools.
        </p>
      ) : (
        <ul className="conn-tools-list">
          {tools.map((tool) => (
            <li className="conn-tool-item" key={tool.name}>
              <div className="conn-tool-item__copy">
                <div className="conn-tool-item__title">
                  <code className="conn-tool-item__name">
                    {tool.serverToolName ?? tool.name}
                  </code>
                  <span
                    className={
                      tool.mode === "read"
                        ? "conn-tool-badge conn-tool-badge--read"
                        : "conn-tool-badge conn-tool-badge--write"
                    }
                  >
                    {tool.mode === "read" ? "Read" : "Write"}
                  </span>
                  {tool.destructiveHint && (
                    <span className="conn-tool-badge conn-tool-badge--warn">
                      Destructive
                    </span>
                  )}
                </div>
                <span className="conn-tool-item__desc">{tool.description}</span>
              </div>
              <div className="conn-tool-item__control">
                {!mcpServer && tool.mode === "read" ? (
                  <span className="conn-tool-auto">Automatic</span>
                ) : mcpServer && tool.mode === "read" ? (
                  <span className="conn-tool-auto">
                    {tool.alwaysAsk ? "Asks first" : "Allowed"}
                  </span>
                ) : (
                  <label className="conn-tool-toggle">
                    <input
                      checked={tool.alwaysAsk}
                      disabled={togglingTool === tool.name}
                      onChange={(event) =>
                        void handleToggleAlwaysAsk(tool, event.target.checked)
                      }
                      type="checkbox"
                    />
                    <span>Always ask</span>
                  </label>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface ConnectorSetupDrawerProps {
  readonly deployStatus?: DeployTargetStatusView | null;
  readonly entry: ExtendedConnectorEntry;
  readonly googleError: string | null;
  readonly googleOAuthStatus: GoogleOAuthConfigStatusView | null;
  readonly isBusy: boolean;
  readonly isConnected?: boolean;
  readonly mcpServer?: McpServerView;
  readonly msConfigured: boolean;
  readonly msPending: boolean;
  readonly msError: string | null;
  readonly msOAuthStatus: MicrosoftOAuthConfigStatusView | null;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
  readonly onDeployStatusChanged?: (next: DeployTargetStatusView) => void;
  readonly onGoogleConnect: () => Promise<void>;
  readonly onGoogleOAuthSaved: (next: GoogleOAuthConfigStatusView) => void;
  readonly onMicrosoftConnect: () => Promise<void>;
  readonly onMicrosoftOAuthChanged: (
    next: MicrosoftOAuthConfigStatusView | null,
  ) => void;
  readonly onRefresh: (force?: boolean) => Promise<void>;
  readonly onStatusMessage: (message: string | null) => void;
}

function isGoogleEntry(id: string): boolean {
  return (
    id === "google" ||
    id === "gmail" ||
    id === "google_calendar" ||
    id === "google_drive"
  );
}

export function ConnectorSetupDrawer({
  deployStatus,
  entry,
  googleError,
  googleOAuthStatus,
  isBusy,
  isConnected = false,
  mcpServer,
  msConfigured,
  msPending,
  msError,
  msOAuthStatus,
  onBusyChange,
  onClose,
  onDeployStatusChanged,
  onGoogleConnect,
  onGoogleOAuthSaved,
  onMicrosoftConnect,
  onMicrosoftOAuthChanged,
  onRefresh,
  onStatusMessage,
}: ConnectorSetupDrawerProps) {
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [googleClientId, setGoogleClientId] = useState("");
  const [googleEnterSecret, setGoogleEnterSecret] = useState(false);
  const [googleConfirmOpen, setGoogleConfirmOpen] = useState(false);
  const [msClientId, setMsClientId] = useState("");
  const [msTenantId, setMsTenantId] = useState(
    msOAuthStatus?.tenantId ?? "common",
  );
  const [notionRoot, setNotionRoot] = useState("");
  const [notionName, setNotionName] = useState("");
  const [sentryOrg, setSentryOrg] = useState("");
  const [sentryProject, setSentryProject] = useState("");

  const [vercelTeamId, setVercelTeamId] = useState(
    deployStatus?.vercel.teamId ?? "",
  );

  const [mcpUrl, setMcpUrl] = useState(entry.endpointUrl ?? "");
  const [mcpClientId, setMcpClientId] = useState("");
  const [useTokenFallback, setUseTokenFallback] = useState(false);
  const isRemote =
    entry.kind === "mcp_remote_oauth" ||
    entry.kind === "mcp_remote_token" ||
    entry.id === "sentry";
  const needsRegistration =
    entry.authAvailability === "requires_registered_app";
  const context7 = entry.id === "context7";
  function switchSignIn(manual: boolean) {
    setUseTokenFallback(manual);
    setDrawerError(null);
    // Context7 uses separate paths for browser sign-in and public/API-key access.
    if (context7) {
      setMcpUrl(
        manual ? "https://mcp.context7.com/mcp" : (entry.endpointUrl ?? ""),
      );
      setHeaderName(manual ? "CONTEXT7_API_KEY" : "Authorization");
    }
  }
  const [headerName, setHeaderName] = useState("Authorization");
  const [needsToken, setNeedsToken] = useState(true);
  const [stdioCommand, setStdioCommand] = useState(entry.command ?? "npx");
  const [stdioArgs, setStdioArgs] = useState((entry.args ?? []).join("\n"));
  const [stdioEnv, setStdioEnv] = useState(
    (entry.secretEnvNames ?? []).join("\n"),
  );

  const isDeployProvider = entry.id === "vercel" || entry.id === "netlify";
  const deployConfigured =
    entry.id === "vercel"
      ? Boolean(deployStatus?.vercel.configured)
      : entry.id === "netlify"
        ? Boolean(deployStatus?.netlify.configured)
        : false;
  const extendedGoogleStatus =
    googleOAuthStatus as GoogleOAuthExtendedStatus | null;
  const googleNeedsSecret =
    extendedGoogleStatus?.readyForSignIn === false ||
    Boolean(extendedGoogleStatus?.setupGuidance);

  async function saveDeployTarget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const bridge = getDeployTargetsBridge();
    if (!bridge?.save) {
      setDrawerError(
        "Direct deploy credentials are not available in this build yet.",
      );
      return;
    }
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      const next =
        entry.id === "vercel"
          ? await bridge.save({
              provider: "vercel",
              ...(vercelTeamId.trim() ? { teamId: vercelTeamId.trim() } : {}),
            })
          : await bridge.save({ provider: "netlify" });
      onDeployStatusChanged?.(next);
      await onRefresh(false);
      onStatusMessage(
        `${entry.name} deploy token saved securely in ${SECURE_STORAGE}.`,
      );
    } catch (error) {
      setDrawerError(
        errorMessage(error, `Could not save ${entry.name} deploy token.`),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function removeDeployTarget() {
    const bridge = getDeployTargetsBridge();
    if (!bridge?.remove) return;
    if (entry.id !== "vercel" && entry.id !== "netlify") return;
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      const next = await bridge.remove(entry.id);
      if (entry.id === "vercel") setVercelTeamId("");
      onDeployStatusChanged?.(next);
      await onRefresh(false);
      onStatusMessage(`${entry.name} deploy token removed.`);
    } catch (error) {
      setDrawerError(
        errorMessage(error, `Could not remove ${entry.name} deploy token.`),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function saveGoogleOAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const configure = window.teyrin?.google?.configureOAuth;
    if (!configure || !googleClientId.trim()) return;
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      const next = await configure({
        clientId: googleClientId.trim(),
        ...(googleEnterSecret ? { enterSecret: true } : {}),
      });
      onGoogleOAuthSaved(next);
      setGoogleClientId("");
      setGoogleEnterSecret(false);
      onStatusMessage(
        `Google OAuth credentials saved securely in ${SECURE_STORAGE}.`,
      );
    } catch (error) {
      setDrawerError(
        errorMessage(error, "Google OAuth credentials could not be saved."),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function saveMicrosoftOAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const msBridge = window.teyrin?.microsoft;
    const trimmedClientId = msClientId.trim();
    const trimmedTenantId = msTenantId.trim() || "common";
    if (!msBridge || !trimmedClientId) return;
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      if (msBridge.saveOAuthConfig) {
        const next = await msBridge.saveOAuthConfig({
          clientId: trimmedClientId,
          tenantId: trimmedTenantId,
        });
        onMicrosoftOAuthChanged(next);
      } else {
        await msBridge.configure({
          clientId: trimmedClientId,
          tenantId: trimmedTenantId,
        });
        const refreshed = await msBridge.oauthStatus?.().catch(() => null);
        onMicrosoftOAuthChanged(
          refreshed ?? {
            configured: true,
            source: "custom",
            tenantId: trimmedTenantId,
          },
        );
      }
      setMsClientId("");
      await onRefresh(false);
      onStatusMessage(
        `Microsoft 365 Azure app credentials saved securely in ${SECURE_STORAGE}.`,
      );
    } catch (error) {
      setDrawerError(
        errorMessage(
          error,
          "Microsoft 365 Azure credentials could not be saved.",
        ),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function clearMicrosoftOAuth() {
    const msBridge = window.teyrin?.microsoft;
    if (!msBridge?.clearOAuthConfig) return;
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      const next = await msBridge.clearOAuthConfig();
      onMicrosoftOAuthChanged(next);
      setMsClientId("");
      setMsTenantId(next.tenantId ?? "common");
      await onRefresh(false);
      onStatusMessage("Cleared saved Microsoft 365 OAuth configuration.");
    } catch (error) {
      setDrawerError(
        errorMessage(error, "Could not clear Microsoft 365 configuration."),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function submitBuiltIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      if (entry.id === "notion") {
        await window.teyrin!.developer.connectNotion({
          ...(notionName.trim() ? { displayName: notionName.trim() } : {}),
          rootId: notionRoot.trim(),
        });
        setNotionRoot("");
        setNotionName("");
      } else if (entry.id === "sentry") {
        await window.teyrin!.developer.connectSentry({
          organisationSlug: sentryOrg.trim(),
          projectSlug: sentryProject.trim(),
        });
      }
      await onRefresh(false);
      onStatusMessage(`${entry.name} connected securely.`);
      onClose();
    } catch (error) {
      setDrawerError(
        errorMessage(error, `${entry.name} could not be connected.`),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function connectMcpBrowserOAuth(existing?: McpServerView) {
    const connectOAuth = window.teyrin?.mcp?.connectOAuth;
    if (!connectOAuth) {
      setDrawerError(
        "Browser sign-in for MCP connectors is not available in this build yet. Switch to token setup below.",
      );
      return;
    }
    const targetUrl = existing?.target ?? mcpUrl.trim();
    if (!targetUrl) {
      setDrawerError("Enter the MCP server HTTPS URL to continue.");
      return;
    }
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      const result = await connectOAuth({
        name: existing?.name ?? entry.name,
        url: targetUrl,
        ...(mcpClientId.trim() ? { clientId: mcpClientId.trim() } : {}),
      });
      await onRefresh(false);
      if (!result.connected) {
        setDrawerError(
          "Sign-in finished, but the tools are not ready. Test the connection or sign in again.",
        );
        return;
      }
      onStatusMessage(`${entry.name} connected via browser sign-in.`);
      onClose();
    } catch (error) {
      setDrawerError(
        errorMessage(error, `Could not finish signing in to ${entry.name}.`),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function submitMcpAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const mcp = window.teyrin?.mcp;
    if (!mcp) return;
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      if (entry.kind === "mcp_stdio") {
        const envNames = parseEnvNames(stdioEnv);
        const local = {
          args: stdioArgs
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean),
          command: stdioCommand.trim(),
          name: entry.name,
        };
        if (envNames.length === 0) {
          await mcp.add({ ...local, transport: "stdio" });
        } else {
          // Values are typed in Teyrin's secure key window, one per variable.
          if (!mcp.addLocalWithSecrets) {
            throw new Error("Secure value entry is unavailable in this build.");
          }
          await mcp.addLocalWithSecrets({ ...local, envNames });
        }
      } else {
        // The fallback form is only used when a token is needed; the
        // token itself is typed in Teyrin's secure key window.
        const wantsToken = needsToken;
        if (wantsToken) {
          if (!mcp.addWithToken) {
            throw new Error("Secure token entry is unavailable in this build.");
          }
          await mcp.addWithToken({
            headerName: headerName.trim() || "Authorization",
            name: entry.name,
            url: mcpUrl.trim(),
          });
        } else {
          await mcp.add({
            name: entry.name,
            transport: "http",
            url: mcpUrl.trim(),
          });
        }
      }
      setStdioEnv("");
      await onRefresh(false);
      onStatusMessage(`${entry.name} added to your connected tools.`);
      onClose();
    } catch (error) {
      setDrawerError(errorMessage(error, `Could not connect ${entry.name}.`));
    } finally {
      onBusyChange(false);
    }
  }

  async function runMcpServerAction(
    action: "remove" | "test" | "toggle",
    server: McpServerView,
  ) {
    const mcp = window.teyrin?.mcp;
    if (!mcp) return;
    onBusyChange(true);
    setDrawerError(null);
    try {
      if (action === "test") {
        await mcp.test(server.id);
        onStatusMessage(`Checked ${server.name}.`);
      } else if (action === "toggle") {
        await mcp.setEnabled(server.id, !server.enabled);
        onStatusMessage(
          server.enabled
            ? `${server.name} turned off.`
            : `${server.name} turned on.`,
        );
      } else {
        await mcp.remove(server.id);
        onStatusMessage(`${server.name} disconnected.`);
        onClose();
      }
      await onRefresh(false);
    } catch (error) {
      setDrawerError(errorMessage(error, `Action on ${server.name} failed.`));
    } finally {
      onBusyChange(false);
    }
  }

  const activeError =
    drawerError ??
    (isGoogleEntry(entry.id)
      ? googleError
      : entry.id === "microsoft"
        ? msError
        : null);

  const msBridge = window.teyrin?.microsoft;
  const msHint = msOAuthStatus?.clientIdHint;
  const msHasSavedCustom = Boolean(
    msOAuthStatus?.configured && msOAuthStatus.source === "custom",
  );

  const mcpConnectBlock = (
    <>
      {(isRemote || entry.kind === "mcp_stdio") && mcpServer && (
        <div className="conn-drawer__section">
          <div className="conn-drawer__status-row">
            <span className="route-copy">
              Endpoint: <code>{mcpServer.target}</code>
              {mcpServer.tools.length > 0
                ? ` · ${mcpServer.tools.length} tool${mcpServer.tools.length === 1 ? "" : "s"}`
                : ""}
            </span>
          </div>
          {mcpServer.error && (
            <pre className="mcp-stderr" role="alert">
              {mcpServer.error}
            </pre>
          )}
          <div className="conn-drawer__actions">
            {mcpServer.transport === "http" &&
              mcpServer.status === "needs_reauth" && (
                <button
                  type="button"
                  className="primary-button"
                  disabled={isBusy}
                  onClick={() => void connectMcpBrowserOAuth(mcpServer)}
                >
                  Sign in again
                </button>
              )}
            <button
              className="secondary-button"
              disabled={isBusy || !mcpServer.enabled}
              onClick={() => void runMcpServerAction("test", mcpServer)}
              type="button"
            >
              Test connection
            </button>
            <button
              className="secondary-button"
              disabled={isBusy}
              onClick={() => void runMcpServerAction("toggle", mcpServer)}
              type="button"
            >
              {mcpServer.enabled ? "Turn off" : "Turn on"}
            </button>
            <button
              className="text-button danger-button"
              disabled={isBusy}
              onClick={() => void runMcpServerAction("remove", mcpServer)}
              type="button"
            >
              Disconnect
            </button>
          </div>
        </div>
      )}

      {isRemote && !mcpServer && !useTokenFallback && (
        <div className="conn-drawer__section">
          {!entry.endpointUrl && (
            <label className="conn-drawer__field">
              <span>MCP server URL</span>
              <input
                type="url"
                placeholder="https://…"
                value={mcpUrl}
                disabled={isBusy}
                onChange={(event) => setMcpUrl(event.target.value)}
              />
            </label>
          )}
          <div className="conn-drawer__actions">
            <button
              className="primary-button"
              disabled={
                isBusy ||
                !mcpUrl.trim() ||
                (needsRegistration && !mcpClientId.trim())
              }
              onClick={() => void connectMcpBrowserOAuth()}
              type="button"
            >
              {isBusy ? "Opening browser…" : "Connect with browser sign-in"}
            </button>
            {entry.id !== "sentry" && (
              <button
                className="text-button"
                disabled={isBusy}
                onClick={() => switchSignIn(true)}
                type="button"
              >
                {context7
                  ? "Use public access or API key"
                  : "Use token instead"}
              </button>
            )}
          </div>
          <details
            className="conn-oauth-details"
            open={needsRegistration || undefined}
          >
            <summary>
              {needsRegistration
                ? "Registered app required"
                : "Advanced sign-in settings"}
            </summary>
            <div className="conn-drawer__form">
              {entry.endpointUrl && (
                <label className="conn-drawer__field">
                  <span>MCP server URL</span>
                  <input
                    disabled={isBusy}
                    onChange={(event) => setMcpUrl(event.target.value)}
                    type="url"
                    value={mcpUrl}
                  />
                </label>
              )}
              <label className="conn-drawer__field">
                <span>
                  {needsRegistration
                    ? "Registered OAuth Client ID"
                    : "OAuth Client ID (optional)"}
                </span>
                <input
                  disabled={isBusy}
                  onChange={(event) => setMcpClientId(event.target.value)}
                  placeholder={
                    needsRegistration
                      ? "Public client ID from your administrator"
                      : "Leave blank for automatic registration"
                  }
                  value={mcpClientId}
                />
              </label>
            </div>
          </details>
        </div>
      )}
      {isRemote && !mcpServer && useTokenFallback && (
        <form
          className="conn-drawer__form"
          onSubmit={(event) => void submitMcpAdd(event)}
        >
          <label className="conn-drawer__field">
            <span>MCP server URL</span>
            <input
              onChange={(event) => setMcpUrl(event.target.value)}
              placeholder="https://mcp.example.com/mcp"
              required
              type="url"
              value={mcpUrl}
            />
          </label>
          <div className="conn-drawer__row">
            <label className="conn-drawer__field">
              <span>Header name</span>
              <input
                onChange={(event) => setHeaderName(event.target.value)}
                placeholder="Authorization"
                value={headerName}
              />
            </label>
            <label className="companion-checkbox">
              <input
                checked={needsToken}
                onChange={(event) => setNeedsToken(event.target.checked)}
                type="checkbox"
              />
              <span>
                Needs an API token (entered in Teyrin&apos;s secure key window)
              </span>
            </label>
          </div>
          <div className="conn-drawer__actions">
            <button
              className="primary-button"
              disabled={isBusy || !mcpUrl.trim()}
              type="submit"
            >
              Save &amp; connect
            </button>
            <button
              className="text-button"
              type="button"
              disabled={isBusy}
              onClick={() => switchSignIn(false)}
            >
              Back to browser sign-in
            </button>
          </div>
        </form>
      )}

      {entry.kind === "mcp_stdio" && !mcpServer && (
        <form
          className="conn-drawer__form"
          onSubmit={(event) => void submitMcpAdd(event)}
        >
          <label className="conn-drawer__field">
            <span>Command</span>
            <input
              onChange={(event) => setStdioCommand(event.target.value)}
              placeholder="npx"
              required
              value={stdioCommand}
            />
          </label>
          <label className="conn-drawer__field">
            <span>Arguments (one per line)</span>
            <textarea
              onChange={(event) => setStdioArgs(event.target.value)}
              rows={2}
              value={stdioArgs}
            />
          </label>
          <label className="conn-drawer__field">
            <span>
              Environment variable names, one per line (optional). Teyrin asks
              for each value in its secure key window.
            </span>
            <textarea
              autoComplete="off"
              onChange={(event) => setStdioEnv(event.target.value)}
              placeholder="API_TOKEN"
              rows={2}
              spellCheck={false}
              value={stdioEnv}
            />
          </label>
          <div className="conn-drawer__actions">
            <button
              className="primary-button"
              disabled={isBusy || !stdioCommand.trim()}
              type="submit"
            >
              Connect local server
            </button>
          </div>
        </form>
      )}
    </>
  );

  return (
    <div
      aria-label={`${entry.name} setup`}
      className="conn-drawer"
      role="region"
    >
      <p className="conn-drawer__desc">{entry.description}</p>

      <p className="conn-drawer__hint">
        {entry.authHint}{" "}
        {entry.docsUrl && (
          <a
            className="conn-drawer__link"
            href={entry.docsUrl}
            onClick={(event) => {
              event.preventDefault();
              openSafeExternalUrl(entry.docsUrl);
            }}
            rel="noreferrer"
          >
            Setup docs
          </a>
        )}
      </p>

      {activeError && (
        <div className="conn-alert conn-alert--danger" role="alert">
          {activeError}
        </div>
      )}

      {(isConnected || Boolean(mcpServer)) && (
        <ConnectedToolsPanel
          connectorId={entry.id}
          connectorName={entry.name}
          mcpServer={mcpServer}
        />
      )}

      {mcpConnectBlock}

      {isDeployProvider && (
        <details className="conn-oauth-details">
          <summary>
            {deployConfigured
              ? "Manage direct deployment token"
              : "Optional setup for direct deployments"}
          </summary>
          <div className="conn-drawer__section">
            <div className="conn-drawer__status-row">
              <span className="route-copy">
                {deployConfigured
                  ? `${entry.name} deploy token is saved in ${SECURE_STORAGE}${entry.id === "vercel" && deployStatus?.vercel.teamId ? ` · Team: ${deployStatus.vercel.teamId}` : ""}.`
                  : `Add your ${entry.name} Personal Access Token to deploy apps and websites with one-click approval.`}
              </span>
              {deployConfigured && (
                <button
                  className="text-button danger-button"
                  disabled={isBusy}
                  onClick={() => void removeDeployTarget()}
                  type="button"
                >
                  Remove token
                </button>
              )}
            </div>

            <form
              className="conn-drawer__form"
              onSubmit={(event) => void saveDeployTarget(event)}
            >
              <p className="conn-drawer__hint">
                The token is typed in Teyrin&apos;s secure key window, so it
                never enters this page, and is stored encrypted in{" "}
                {SECURE_STORAGE}.
              </p>
              {entry.id === "vercel" && (
                <label className="conn-drawer__field">
                  <span>Vercel Team ID (optional)</span>
                  <input
                    autoComplete="off"
                    onChange={(event) => setVercelTeamId(event.target.value)}
                    placeholder="team_… (leave blank for personal account)"
                    spellCheck={false}
                    value={vercelTeamId}
                  />
                </label>
              )}
              <div className="conn-drawer__actions">
                <button
                  className="primary-button"
                  disabled={isBusy}
                  type="submit"
                >
                  {deployConfigured
                    ? "Replace deploy token…"
                    : "Enter deploy token…"}
                </button>
                <button
                  className="text-button"
                  disabled={isBusy}
                  onClick={onClose}
                  type="button"
                >
                  Done
                </button>
              </div>
            </form>
          </div>
        </details>
      )}

      {isGoogleEntry(entry.id) && (
        <div className="conn-drawer__section">
          <div className="conn-drawer__status-row">
            <span className="route-copy">
              {googleOAuthStatus?.hasCustomClientId
                ? `Custom Desktop OAuth Client ID (${googleOAuthStatus.clientIdPreview ?? "saved"})${googleOAuthStatus.hasClientSecret ? " · Client Secret saved" : " · No Client Secret saved"}`
                : "Google is currently reviewing Teyrin for general accounts. Until approved, use an App Password on the Gmail card, request tester access at hello@teyrin.app, or enter your own Google OAuth credentials below."}
            </span>
            <button
              className="primary-button"
              disabled={isBusy}
              onClick={() => setGoogleConfirmOpen((prev) => !prev)}
              type="button"
            >
              {isBusy ? "Signing in…" : "Sign in with Google"}
            </button>
          </div>
          <div
            className="conn-alert"
            data-testid="google-workspace-isolation-notice"
            role="note"
          >
            <strong>Google Workspace Limited Use — AI data isolation</strong>
            <p className="conn-drawer__hint">
              Allowed for Gmail, Drive &amp; Calendar chats:{" "}
              <strong>Ollama</strong> (local / offline),{" "}
              <strong>OpenRouter</strong> (forced Zero Data Retention and data
              collection denied; free endpoints blocked),{" "}
              <strong>Anthropic API</strong> (commercial),{" "}
              <strong>OpenAI API</strong> (commercial), and{" "}
              <strong>Teyrin hosted plans</strong> (DeepInfra Zero Data
              Retention).
            </p>
            <p className="conn-drawer__hint">
              Blocked automatically: DeepSeek, Google Gemini BYOK API, Mistral
              BYOK API, Alibaba Cloud, MiniMax, NVIDIA, AllModels, custom
              generic endpoints, and consumer CLI subscriptions. Google
              Workspace chats stay local on this computer (excluded from Cloud
              Sync and automatic memory extraction).
            </p>
          </div>

          {(googleConfirmOpen || googleNeedsSecret) && (
            <div
              aria-label="Google sign-in confirmation and setup"
              className="conn-google-sheet"
              role="region"
            >
              <div className="conn-google-sheet__title">
                Connect Gmail, Google Calendar, and Google Drive
              </div>
              <p className="conn-drawer__hint">
                One Google sign-in connects Gmail, Calendar, and Drive together.
                Tokens stay encrypted in {SECURE_STORAGE} and are never sent to
                AI models.
              </p>
              {googleNeedsSecret && (
                <div className="conn-alert conn-alert--warning" role="status">
                  {extendedGoogleStatus?.setupGuidance ??
                    "Google requires a Desktop OAuth Client ID and Client Secret before browser sign-in can finish. Enter them in the credentials section below."}
                </div>
              )}
              {extendedGoogleStatus?.testingModeNotice && (
                <p className="conn-drawer__hint conn-google-sheet__notice">
                  {extendedGoogleStatus.testingModeNotice}
                </p>
              )}
              <div className="conn-drawer__actions">
                <button
                  className="primary-button"
                  disabled={isBusy || googleNeedsSecret}
                  onClick={() => void onGoogleConnect()}
                  type="button"
                >
                  {isBusy ? "Signing in…" : "Continue to Google sign-in"}
                </button>
                {googleConfirmOpen && (
                  <button
                    className="text-button"
                    disabled={isBusy}
                    onClick={() => setGoogleConfirmOpen(false)}
                    type="button"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}

          <details
            className="conn-oauth-details"
            open={Boolean(
              googleError ||
              googleOAuthStatus?.hasCustomClientId ||
              googleNeedsSecret,
            )}
          >
            <summary>
              Custom Google OAuth credentials (Client ID &amp; Secret)
            </summary>
            <form
              className="conn-drawer__form"
              onSubmit={(event) => void saveGoogleOAuth(event)}
            >
              <label className="conn-drawer__field">
                <span>Google OAuth Client ID</span>
                <input
                  autoComplete="off"
                  onChange={(event) => setGoogleClientId(event.target.value)}
                  placeholder="1234567890-abc.apps.googleusercontent.com"
                  required
                  spellCheck={false}
                  value={googleClientId}
                />
              </label>
              <label className="companion-checkbox">
                <input
                  checked={googleEnterSecret}
                  onChange={(event) =>
                    setGoogleEnterSecret(event.target.checked)
                  }
                  type="checkbox"
                />
                <span>
                  Also add the Client Secret (typed in Teyrin&apos;s secure key
                  window, stored encrypted in {SECURE_STORAGE})
                </span>
              </label>
              <div className="conn-drawer__actions">
                <button
                  className="secondary-button"
                  disabled={isBusy || !googleClientId.trim()}
                  type="submit"
                >
                  Save credentials
                </button>
              </div>
            </form>
          </details>
        </div>
      )}

      {entry.id === "microsoft" && (
        <div className="conn-drawer__section">
          <div className="conn-drawer__status-row">
            <span className="route-copy">
              {msOAuthStatus?.source === "builtin"
                ? "Use your Microsoft work or school account. Teyrin will request access to your profile, mail and files."
                : msConfigured
                  ? `Azure App Registration configured${msHint ? ` (${msHint})` : ""}${msOAuthStatus?.tenantId ? ` · Tenant: ${msOAuthStatus.tenantId}` : ""}.`
                  : "Enter your Azure App Registration Client ID and Tenant ID below to enable Microsoft 365 sign-in."}
            </span>
            <button
              className="primary-button"
              disabled={isBusy || msPending || !msConfigured}
              onClick={() => void onMicrosoftConnect()}
              type="button"
            >
              {msPending
                ? "Waiting for Microsoft…"
                : isBusy
                  ? "Signing in…"
                  : "Sign in with Microsoft"}
            </button>
          </div>

          <details
            className="conn-oauth-details"
            open={!msConfigured || Boolean(msError)}
          >
            <summary>
              {msConfigured
                ? "Advanced settings for a custom Microsoft app"
                : "Azure App Registration credentials (Client ID & Tenant ID)"}
            </summary>
            <form
              className="conn-drawer__form"
              onSubmit={(event) => void saveMicrosoftOAuth(event)}
            >
              <label className="conn-drawer__field">
                <span>Azure Application (client) ID</span>
                <input
                  autoComplete="off"
                  onChange={(event) => setMsClientId(event.target.value)}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  required
                  spellCheck={false}
                  value={msClientId}
                />
              </label>
              <label className="conn-drawer__field">
                <span>Directory (tenant) ID</span>
                <input
                  autoComplete="off"
                  onChange={(event) => setMsTenantId(event.target.value)}
                  placeholder="common, organizations, consumers, or tenant GUID"
                  spellCheck={false}
                  value={msTenantId}
                />
              </label>
              <div className="conn-drawer__actions">
                <button
                  className={
                    msConfigured ? "secondary-button" : "primary-button"
                  }
                  disabled={isBusy || !msClientId.trim()}
                  type="submit"
                >
                  Save Azure credentials
                </button>
                {msHasSavedCustom && msBridge?.clearOAuthConfig && (
                  <button
                    className="text-button danger-button"
                    disabled={isBusy}
                    onClick={() => void clearMicrosoftOAuth()}
                    type="button"
                  >
                    Clear saved config
                  </button>
                )}
              </div>
            </form>
          </details>
        </div>
      )}

      {(entry.id === "notion" || entry.id === "sentry") && (
        <details
          className="conn-oauth-details"
          open={entry.id === "notion" || undefined}
        >
          <summary>
            {entry.id === "sentry"
              ? "Optional native project connection"
              : "Choose a Notion page"}
          </summary>
          <form
            className="conn-drawer__form"
            onSubmit={(event) => void submitBuiltIn(event)}
          >
            {entry.id === "notion" && (
              <>
                <label className="conn-drawer__field">
                  <span>Notion page URL or UUID</span>
                  <input
                    onChange={(event) => setNotionRoot(event.target.value)}
                    placeholder="https://www.notion.so/…"
                    required
                    value={notionRoot}
                  />
                </label>
                <label className="conn-drawer__field">
                  <span>Label (optional)</span>
                  <input
                    onChange={(event) => setNotionName(event.target.value)}
                    placeholder="Workspace Wiki"
                    value={notionName}
                  />
                </label>
              </>
            )}
            {entry.id === "sentry" && (
              <>
                <label className="conn-drawer__field">
                  <span>Sentry organisation slug</span>
                  <input
                    onChange={(event) => setSentryOrg(event.target.value)}
                    placeholder="my-org"
                    required
                    value={sentryOrg}
                  />
                </label>
                <label className="conn-drawer__field">
                  <span>Sentry project slug</span>
                  <input
                    onChange={(event) => setSentryProject(event.target.value)}
                    placeholder="web-app"
                    required
                    value={sentryProject}
                  />
                </label>
              </>
            )}
            <div className="conn-drawer__actions">
              <button
                className="primary-button"
                disabled={isBusy}
                type="submit"
              >
                Connect {entry.name}
              </button>
            </div>
          </form>
        </details>
      )}
    </div>
  );
}
