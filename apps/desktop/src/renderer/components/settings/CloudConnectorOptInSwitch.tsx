import { useState } from "react";

import { errorMessage } from "../../types/app";

export type CloudConnectorProviderKindView =
  | "github"
  | "google_workspace"
  | "linear"
  | "microsoft_365"
  | "notion"
  | "remote_mcp"
  | "stripe";

export interface PromotedCloudConnectorItemView {
  readonly connectorId: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly endpointUrl?: string;
  readonly executionBadge: "Via Teyrin Cloud";
  readonly hasRefreshToken?: boolean;
  readonly hasSecret: boolean;
  readonly providerKind: CloudConnectorProviderKindView;
  readonly revision?: number;
  readonly updatedAt: string;
  readonly zdrRequired: boolean;
}

export interface CloudConnectorsListStateView {
  readonly available: boolean;
  readonly cloudSyncEnabled?: boolean;
  readonly connectors: readonly PromotedCloudConnectorItemView[];
  readonly error?: string;
  readonly googleCloudConnectorsEnabled: boolean;
  readonly hasPaidPlan: boolean;
}

export interface CloudConnectorsBridge {
  readonly listCloudConnectors?: () => Promise<CloudConnectorsListStateView>;
  readonly promoteConnector?: (input: {
    readonly connectorId: string;
    readonly displayName?: string;
    readonly explicitOptIn: true;
    readonly mcpServerId?: string;
    readonly providerKind: CloudConnectorProviderKindView;
  }) => Promise<{
    readonly connector: PromotedCloudConnectorItemView;
    readonly ok: true;
    readonly promoted: true;
  }>;
  readonly revokeCloudConnector?: (input: {
    readonly connectorId: string;
  }) => Promise<{
    readonly connectorId: string;
    readonly deleted: true;
    readonly ok: true;
  }>;
}

export function getCloudConnectorsBridge(): CloudConnectorsBridge | undefined {
  return (
    window.teyrin as { readonly cloudSync?: CloudConnectorsBridge } | undefined
  )?.cloudSync;
}

export function normalizeRendererCloudConnectorId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "_")
    .replace(/^[^a-z0-9]+/u, "")
    .slice(0, 48);
  if (cleaned === "microsoft") return "microsoft_365";
  if (
    cleaned === "google" ||
    cleaned === "gmail" ||
    cleaned === "google_drive" ||
    cleaned === "google_calendar"
  ) {
    return "google_workspace";
  }
  return cleaned || "mcp_connector";
}

export interface CloudPromotionTarget {
  readonly connectorId: string;
  readonly displayName: string;
  readonly isGoogleWorkspace?: boolean;
  readonly mcpServerId?: string;
  readonly providerKind: CloudConnectorProviderKindView;
}

export function resolveCloudPromotionTarget(input: {
  readonly entryId: string;
  readonly entryName: string;
  readonly isGoogleConnected?: boolean;
  readonly mcpServer?: McpServerView;
}): CloudPromotionTarget | undefined {
  const { entryId, entryName, isGoogleConnected, mcpServer } = input;
  if (entryId === "microsoft") {
    return {
      connectorId: "microsoft_365",
      displayName: "Microsoft 365",
      providerKind: "microsoft_365",
    };
  }
  if (entryId === "github") {
    return {
      connectorId: "github",
      displayName: "GitHub",
      providerKind: "github",
    };
  }
  if (entryId === "notion") {
    return {
      connectorId: "notion",
      displayName: "Notion",
      ...(mcpServer?.transport === "http" ? { mcpServerId: mcpServer.id } : {}),
      providerKind: "notion",
    };
  }
  if (
    (entryId === "gmail" ||
      entryId === "google_calendar" ||
      entryId === "google_drive") &&
    isGoogleConnected
  ) {
    return {
      connectorId: "google_workspace",
      displayName: "Google Workspace",
      isGoogleWorkspace: true,
      providerKind: "google_workspace",
    };
  }
  if (mcpServer && mcpServer.transport === "http" && mcpServer.enabled) {
    if (entryId === "linear") {
      return {
        connectorId: "linear",
        displayName: "Linear",
        mcpServerId: mcpServer.id,
        providerKind: "linear",
      };
    }
    if (entryId === "stripe") {
      return {
        connectorId: "stripe",
        displayName: "Stripe",
        mcpServerId: mcpServer.id,
        providerKind: "stripe",
      };
    }
    return {
      connectorId: normalizeRendererCloudConnectorId(
        entryId.startsWith("custom-mcp:") ? `mcp_${mcpServer.id}` : entryId,
      ),
      displayName: entryName || mcpServer.name,
      mcpServerId: mcpServer.id,
      providerKind: "remote_mcp",
    };
  }
  return undefined;
}

export interface CloudConnectorOptInSwitchProps {
  readonly cloudState: CloudConnectorsListStateView | null;
  readonly onCloudStateChanged: (
    updater: (
      prev: CloudConnectorsListStateView | null,
    ) => CloudConnectorsListStateView | null,
  ) => void;
  readonly onStatusMessage: (message: string | null) => void;
  readonly target: CloudPromotionTarget;
}

export function CloudConnectorOptInSwitch({
  cloudState,
  onCloudStateChanged,
  onStatusMessage,
  target,
}: CloudConnectorOptInSwitchProps) {
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const promotedRecord = cloudState?.connectors.find(
    (item) => item.connectorId === target.connectorId,
  );
  const isPromoted = Boolean(promotedRecord && promotedRecord.enabled);
  const googleBlocked =
    target.isGoogleWorkspace === true &&
    cloudState?.googleCloudConnectorsEnabled !== true;
  const unavailable = !cloudState?.available || !cloudState?.hasPaidPlan;
  const syncRequired = !unavailable && cloudState?.cloudSyncEnabled !== true;
  const disabled =
    busy || googleBlocked || unavailable || (syncRequired && !isPromoted);
  const switchId = `cloud-connector-opt-in-${target.connectorId}`;

  async function handleToggle(nextEnabled: boolean) {
    const bridge = getCloudConnectorsBridge();
    if (!bridge) {
      setLocalError("Teyrin Cloud connector controls are unavailable.");
      return;
    }
    setBusy(true);
    setLocalError(null);
    onStatusMessage(null);
    try {
      if (nextEnabled) {
        if (!bridge.promoteConnector) {
          throw new Error("Cloud connector promotion is unavailable.");
        }
        const res = await bridge.promoteConnector({
          connectorId: target.connectorId,
          displayName: target.displayName,
          explicitOptIn: true,
          ...(target.mcpServerId ? { mcpServerId: target.mcpServerId } : {}),
          providerKind: target.providerKind,
        });
        onCloudStateChanged((prev) => {
          const base: CloudConnectorsListStateView = prev ?? {
            available: true,
            cloudSyncEnabled: true,
            connectors: [],
            googleCloudConnectorsEnabled: false,
            hasPaidPlan: true,
          };
          const filtered = base.connectors.filter(
            (c) => c.connectorId !== res.connector.connectorId,
          );
          return {
            ...base,
            connectors: [...filtered, res.connector],
          };
        });
        onStatusMessage(
          `${target.displayName} now also works on your phone when this computer is off (Via Teyrin Cloud).`,
        );
      } else {
        if (!bridge.revokeCloudConnector) {
          throw new Error("Cloud connector removal is unavailable.");
        }
        await bridge.revokeCloudConnector({
          connectorId: target.connectorId,
        });
        onCloudStateChanged((prev) =>
          prev
            ? {
                ...prev,
                connectors: prev.connectors.filter(
                  (c) => c.connectorId !== target.connectorId,
                ),
              }
            : prev,
        );
        onStatusMessage(
          `Removed ${target.displayName} from Teyrin Cloud. Your desktop connection stays active.`,
        );
      }
    } catch (error) {
      const msg = errorMessage(
        error,
        nextEnabled
          ? `Could not enable ${target.displayName} via Teyrin Cloud.`
          : `Could not remove ${target.displayName} from Teyrin Cloud.`,
      );
      setLocalError(msg);
      onStatusMessage(msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="conn-cloud-optin"
      data-testid={`cloud-connector-optin-${target.connectorId}`}
      style={{
        borderTop: "1px solid var(--teyrin-border-subtle)",
        marginTop: "12px",
        paddingTop: "12px",
      }}
    >
      <div
        style={{
          alignItems: "center",
          display: "flex",
          gap: "12px",
          justifyContent: "space-between",
        }}
      >
        <div style={{ flex: 1 }}>
          <label
            className={
              disabled
                ? "conn-claude-cli-toggle conn-claude-cli-toggle--disabled"
                : "conn-claude-cli-toggle"
            }
            htmlFor={switchId}
          >
            <input
              aria-checked={isPromoted}
              checked={isPromoted}
              className="conn-claude-cli-toggle__input"
              disabled={disabled}
              id={switchId}
              onChange={(event) => void handleToggle(event.target.checked)}
              role="switch"
              type="checkbox"
            />
            <span aria-hidden="true" className="conn-claude-cli-toggle__track">
              <span className="conn-claude-cli-toggle__thumb" />
            </span>
            <span className="conn-claude-cli-toggle__label">
              Also works on phone when PC is off (Via Teyrin Cloud)
            </span>
          </label>
          <p className="conn-drawer__hint" style={{ marginTop: "4px" }}>
            {googleBlocked
              ? "Desktop only by default until Google Cloud (CASA) verification is enabled."
              : unavailable
                ? "Requires an active Cloud Sync, Plus, or Pro plan to run connectors via Teyrin Cloud when this computer is off."
                : syncRequired && !isPromoted
                  ? "Turn on Cloud Sync first so your phone shares your encrypted key."
                  : isPromoted
                    ? "Enabled via Teyrin Cloud. Writes, sends, deletions, and payments still ask for approval on your phone. Turn off anytime to wipe the cloud credentials immediately."
                    : "Opt in to store an encrypted copy of this connection in Teyrin Cloud so your phone can use it when this computer is off."}
          </p>
        </div>
        {isPromoted && (
          <span className="conn-account-chip">Via Teyrin Cloud</span>
        )}
        {googleBlocked && (
          <span className="conn-account-chip">Desktop only</span>
        )}
      </div>
      {localError && (
        <div
          className="conn-alert conn-alert--danger"
          role="alert"
          style={{ marginTop: "8px" }}
        >
          {localError}
        </div>
      )}
    </div>
  );
}
