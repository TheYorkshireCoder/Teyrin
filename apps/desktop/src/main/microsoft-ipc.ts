export const MICROSOFT_IPC = {
  clearOAuthConfig: "teyrin:microsoft:clear-oauth-config",
  configure: "teyrin:microsoft:configure",
  connect: "teyrin:microsoft:connect",
  disconnect: "teyrin:microsoft:disconnect",
  discoverSharePointDrives:
    "teyrin:microsoft:evidence:discover-sharepoint-drives",
  enableSharePoint: "teyrin:microsoft:enable-sharepoint",
  getEvidence: "teyrin:microsoft:evidence:get-state",
  getState: "teyrin:microsoft:get-state",
  oauthStatus: "teyrin:microsoft:oauth-status",
  openEvidenceSource: "teyrin:microsoft:evidence:open-source",
  refreshEvidenceRoots: "teyrin:microsoft:evidence:refresh-roots",
  saveOAuthConfig: "teyrin:microsoft:save-oauth-config",
  searchEvidence: "teyrin:microsoft:evidence:search",
  searchSharePointSites: "teyrin:microsoft:evidence:search-sharepoint-sites",
  selectEvidenceRoot: "teyrin:microsoft:evidence:select-root",
  syncEvidence: "teyrin:microsoft:evidence:sync",
} as const;

export interface MicrosoftConfigurationInput {
  readonly clientId: string;
  readonly tenantId: string;
}

export interface MicrosoftOAuthConfigStatusView {
  readonly clientIdHint?: string;
  readonly configured: boolean;
  readonly source: "builtin" | "custom" | "env" | "none";
  readonly tenantId?: string;
}

export interface MicrosoftConnectionView {
  readonly capabilities: readonly string[];
  readonly displayName: string;
  readonly health: {
    readonly errorCode?: string;
    readonly status: string;
  };
  readonly id: string;
  readonly status: string;
  readonly userPrincipalName: string;
}

export interface MicrosoftDesktopState {
  readonly authorisationPending: boolean;
  readonly configured: boolean;
  readonly connections: readonly MicrosoftConnectionView[];
}

export interface MicrosoftEvidenceRootView {
  readonly connectionId: string;
  readonly kind:
    "microsoft_onedrive" | "microsoft_outlook" | "microsoft_sharepoint";
  readonly lastSyncedAt?: string;
  readonly name: string;
  readonly providerObjectId: string;
  readonly rootId: string;
  readonly providerParentObjectId?: string;
  readonly selected: boolean;
}

export interface MicrosoftSharePointSiteView {
  readonly deepLink?: string;
  readonly name: string;
  readonly providerObjectId: string;
}

export interface MicrosoftEvidenceView {
  readonly roots: readonly MicrosoftEvidenceRootView[];
}

export interface MicrosoftEvidenceResultView {
  readonly classification:
    "confidential" | "internal" | "public" | "restricted";
  readonly citation: {
    readonly classification:
      "confidential" | "internal" | "public" | "restricted";
    readonly checksum: string;
    readonly deepLink?: string;
    readonly locator: string;
    readonly permissionCapturedAt?: string;
    readonly permissionLineage?: readonly string[];
    readonly permissionStatus: "active" | "revoked";
    readonly sourceId: string;
    readonly title: string;
    readonly versionId: string;
  };
  readonly snippet: string;
  readonly rootId: string;
  readonly sourceType: "attachment" | "email" | "file";
  readonly title: string;
}

export interface MicrosoftSyncSummaryView {
  readonly changed: number;
  readonly deleted: number;
  readonly hasMore: boolean;
  readonly rootsProcessed: number;
}

export interface MicrosoftEvidenceOpenResultView {
  readonly status: "opened";
}
