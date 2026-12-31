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
  /** One yes covers every connection, now and later. */
  readonly sharesAll?: boolean;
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
  readonly shareAllConnections?: (enabled: boolean) => Promise<{
    readonly failed: readonly string[];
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
          `${target.displayName} now works on your phone and your other computers.`,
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
          `${target.displayName} now needs this computer to be on. The copy in Teyrin Cloud is deleted.`,
        );
      }
    } catch (error) {
      const msg = errorMessage(
        error,
        nextEnabled
          ? `Could not share ${target.displayName} with your phone.`
          : `Could not remove the copy of ${target.displayName} in Teyrin Cloud.`,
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
              Use on my other devices
            </span>
          </label>
          <p className="conn-drawer__hint" style={{ marginTop: "4px" }}>
            {googleBlocked
              ? "Google needs this computer to be on for now, until Google has finished checking Teyrin Cloud."
              : unavailable
                ? "Comes with a Teyrin plan."
                : syncRequired && !isPromoted
                  ? "Turn on Cloud Sync first."
                  : isPromoted
                    ? "Your phone and other computers can use this. Sending, changing, deleting and paying still ask you first."
                    : "Keeps an encrypted copy of this sign-in in Teyrin Cloud, so your phone and other computers can use it."}
          </p>
        </div>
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

/** One switch for every connection, so nobody signs in twice. */
export function ShareAllConnectionsSwitch({
  cloudState,
  onChanged,
  onStatusMessage,
}: {
  readonly cloudState: CloudConnectorsListStateView | null;
  readonly onChanged: () => Promise<void> | void;
  readonly onStatusMessage: (message: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const share = getCloudConnectorsBridge()?.shareAllConnections;
  if (!share || !cloudState?.available) return null;
  const isOn = cloudState.sharesAll === true;
  const names = cloudState.connectors
    .filter((item) => item.enabled)
    .map((item) => item.displayName.replace(/\s*\(.*\)$/u, ""));
  const blocked = !cloudState.hasPaidPlan
    ? "Comes with a Teyrin plan."
    : cloudState.cloudSyncEnabled !== true
      ? "Turn on Cloud Sync first."
      : undefined;

  async function handleToggle(enabled: boolean) {
    setBusy(true);
    onStatusMessage(null);
    try {
      const { failed } = await share!(enabled);
      onStatusMessage(
        failed.length > 0
          ? enabled
            ? `Could not share ${failed.join(", ")} just now. Teyrin will try again.`
            : `Could not delete the copy of ${failed.join(", ")}. Try turning it off on its own below.`
          : enabled
            ? "Your phone and other computers can now use your connections."
            : "Your connections now need this computer to be on. The copies in Teyrin Cloud are deleted.",
      );
    } catch (error) {
      onStatusMessage(errorMessage(error, "Could not change this just now."));
    } finally {
      await onChanged();
      setBusy(false);
    }
  }

  return (
    <div className="conn-share-all" data-testid="share-all-connections">
      <label
        className={
          busy || (blocked && !isOn)
            ? "conn-claude-cli-toggle conn-claude-cli-toggle--disabled"
            : "conn-claude-cli-toggle"
        }
      >
        <input
          aria-checked={isOn}
          checked={isOn}
          className="conn-claude-cli-toggle__input"
          disabled={busy || Boolean(blocked && !isOn)}
          onChange={(event) => void handleToggle(event.target.checked)}
          role="switch"
          type="checkbox"
        />
        <span aria-hidden="true" className="conn-claude-cli-toggle__track">
          <span className="conn-claude-cli-toggle__thumb" />
        </span>
        <span className="conn-claude-cli-toggle__label">
          Use these on my other devices
        </span>
      </label>
      <p className="conn-drawer__hint">
        {blocked && !isOn
          ? blocked
          : isOn && names.length > 0
            ? `On your phone and other computers: ${names.join(", ")}. Anything you connect later is added for you.`
            : "Your phone can use them while this computer is off, and your other computers get them too. You never sign in twice."}
      </p>
    </div>
  );
}
